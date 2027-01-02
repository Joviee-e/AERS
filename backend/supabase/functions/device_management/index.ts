import { createClient } from "@supabase/supabase-js";

const UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const MAX_BODY_BYTES = 16_384;

export interface DeviceManagementDeps {
  authenticateRider: (
    authHeader: string | null,
  ) => Promise<{ userId: string | null; error?: string }>;
  startPairing: (params: {
    p_rider_id: string;
    p_device_identifier: string;
    p_device_name: string | null;
    p_challenge: string;
    p_ttl_seconds: number;
  }) => Promise<{ data: Record<string, unknown> | null; error: string | null }>;
  confirmPairing: (params: {
    p_rider_id: string;
    p_device_identifier: string;
    p_device_key_hash: string;
    p_firmware_version: string | null;
  }) => Promise<{ data: Record<string, unknown> | null; error: string | null }>;
  recordHeartbeat: (params: {
    p_device_id: string;
    p_rider_id: string;
    p_device_key_hash: string;
    p_battery_percent: number | null;
    p_firmware_version: string | null;
  }) => Promise<{ data: Record<string, unknown> | null; error: string | null }>;
  rotateCredential: (params: {
    p_device_id: string;
    p_rider_id: string;
    p_new_device_key_hash: string;
  }) => Promise<{ data: Record<string, unknown> | null; error: string | null }>;
  revokeDevice: (params: {
    p_device_id: string;
    p_rider_id: string;
  }) => Promise<{ data: Record<string, unknown> | null; error: string | null }>;
  generateSecret?: () => string;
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

function defaultGenerateSecret(): string {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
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

export function createDeviceManagementHandler(deps: DeviceManagementDeps) {
  const generateSecret = deps.generateSecret ?? defaultGenerateSecret;

  return async function handleDeviceManagement(
    req: Request,
  ): Promise<Response> {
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

    const action = typeof body.action === "string" ? body.action.trim() : "";

    if (action === "heartbeat") {
      const deviceId = typeof body.device_id === "string"
        ? body.device_id.trim()
        : "";
      const riderId = typeof body.rider_id === "string"
        ? body.rider_id.trim()
        : "";
      const deviceKey = typeof body.device_key === "string"
        ? body.device_key.trim()
        : "";

      if (
        !UUID_REGEX.test(deviceId) ||
        !UUID_REGEX.test(riderId) ||
        deviceKey.length < 16 ||
        deviceKey.length > 256
      ) {
        return jsonResponse(
          { error: "Valid device_id, rider_id, and device_key are required" },
          400,
        );
      }

      let batteryPercent: number | null = null;
      if (body.battery_percent !== undefined && body.battery_percent !== null) {
        if (
          typeof body.battery_percent !== "number" ||
          !Number.isInteger(body.battery_percent) ||
          body.battery_percent < 0 ||
          body.battery_percent > 100
        ) {
          return jsonResponse(
            { error: "battery_percent must be an integer between 0 and 100" },
            400,
          );
        }
        batteryPercent = body.battery_percent;
      }

      const firmwareVersion = typeof body.firmware_version === "string"
        ? body.firmware_version.trim().slice(0, 64)
        : null;

      const keyHash = await sha256Hex(deviceKey);
      const { data, error } = await deps.recordHeartbeat({
        p_device_id: deviceId,
        p_rider_id: riderId,
        p_device_key_hash: keyHash,
        p_battery_percent: batteryPercent,
        p_firmware_version: firmwareVersion,
      });

      if (error || !data) {
        return jsonResponse({ error: "Failed to record heartbeat" }, 500);
      }
      if (data.accepted !== true) {
        return jsonResponse(
          {
            error: "Device authentication failed",
            reason: data.reason ?? "INVALID_DEVICE_CREDENTIAL",
          },
          401,
        );
      }
      return jsonResponse({ success: true, ...data });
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

    if (action === "start_pair") {
      const deviceIdentifier = typeof body.device_identifier === "string"
        ? body.device_identifier.trim()
        : "";
      if (deviceIdentifier.length < 3 || deviceIdentifier.length > 128) {
        return jsonResponse(
          { error: "Valid device_identifier (3-128 chars) is required" },
          400,
        );
      }
      const deviceName = typeof body.device_name === "string" &&
          body.device_name.trim().length > 0
        ? body.device_name.trim().slice(0, 128)
        : deviceIdentifier;
      const ttlSeconds = typeof body.ttl_seconds === "number" &&
          Number.isInteger(body.ttl_seconds) &&
          body.ttl_seconds >= 30 &&
          body.ttl_seconds <= 600
        ? body.ttl_seconds
        : 120;

      const challenge = generateSecret();
      const { data, error } = await deps.startPairing({
        p_rider_id: riderId,
        p_device_identifier: deviceIdentifier,
        p_device_name: deviceName,
        p_challenge: challenge,
        p_ttl_seconds: ttlSeconds,
      });
      if (error || !data) {
        return jsonResponse({ error: "Failed to start device pairing" }, 500);
      }
      if (data.started === false) {
        return jsonResponse(
          {
            error: "Pairing rejected",
            reason: data.reason ?? "PAIRING_CONFLICT",
          },
          409,
        );
      }
      return jsonResponse({
        success: true,
        pairing_challenge: challenge,
        ...data,
      });
    }

    if (action === "confirm_pair") {
      const deviceIdentifier = typeof body.device_identifier === "string"
        ? body.device_identifier.trim()
        : "";
      if (deviceIdentifier.length < 3 || deviceIdentifier.length > 128) {
        return jsonResponse(
          { error: "Valid device_identifier is required" },
          400,
        );
      }
      const firmwareVersion = typeof body.firmware_version === "string"
        ? body.firmware_version.trim().slice(0, 64)
        : null;

      const deviceKey = generateSecret();
      const keyHash = await sha256Hex(deviceKey);

      const { data, error } = await deps.confirmPairing({
        p_rider_id: riderId,
        p_device_identifier: deviceIdentifier,
        p_device_key_hash: keyHash,
        p_firmware_version: firmwareVersion,
      });
      if (error || !data) {
        return jsonResponse({ error: "Failed to confirm device pairing" }, 500);
      }
      if (data.confirmed !== true) {
        return jsonResponse(
          {
            error: "Device pairing confirmation failed",
            reason: data.reason ?? "PAIRING_FAILED",
          },
          409,
        );
      }
      return jsonResponse({
        success: true,
        device_key: deviceKey,
        ...data,
      });
    }

    if (action === "rotate") {
      const deviceId = typeof body.device_id === "string"
        ? body.device_id.trim()
        : "";
      if (!UUID_REGEX.test(deviceId)) {
        return jsonResponse({ error: "Valid device_id UUID is required" }, 400);
      }
      const newDeviceKey = generateSecret();
      const newKeyHash = await sha256Hex(newDeviceKey);
      const { data, error } = await deps.rotateCredential({
        p_device_id: deviceId,
        p_rider_id: riderId,
        p_new_device_key_hash: newKeyHash,
      });
      if (error || !data) {
        return jsonResponse({ error: "Failed to rotate credential" }, 500);
      }
      if (data.rotated === false) {
        return jsonResponse(
          {
            error: "Credential rotation failed",
            reason: data.reason ?? "ROTATION_FAILED",
          },
          409,
        );
      }
      return jsonResponse({
        success: true,
        device_key: newDeviceKey,
        ...data,
      });
    }

    if (action === "revoke") {
      const deviceId = typeof body.device_id === "string"
        ? body.device_id.trim()
        : "";
      if (!UUID_REGEX.test(deviceId)) {
        return jsonResponse({ error: "Valid device_id UUID is required" }, 400);
      }
      const { data, error } = await deps.revokeDevice({
        p_device_id: deviceId,
        p_rider_id: riderId,
      });
      if (error || !data) {
        return jsonResponse({ error: "Failed to revoke device" }, 500);
      }
      if (data.revoked === false) {
        return jsonResponse(
          {
            error: "Device revocation failed",
            reason: data.reason ?? "DEVICE_NOT_FOUND",
          },
          404,
        );
      }
      return jsonResponse({ success: true, ...data });
    }

    return jsonResponse(
      {
        error:
          "Invalid action; expected start_pair, confirm_pair, heartbeat, rotate, or revoke",
      },
      400,
    );
  };
}

function createRuntimeDeps(): DeviceManagementDeps {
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
    async startPairing(params) {
      const { data, error } = await adminClient.rpc(
        "start_device_pairing",
        params,
      );
      if (error) return { data: null, error: error.message };
      return {
        data: (data ?? null) as Record<string, unknown> | null,
        error: null,
      };
    },
    async confirmPairing(params) {
      const { data, error } = await adminClient.rpc(
        "confirm_device_pairing",
        params,
      );
      if (error) return { data: null, error: error.message };
      return {
        data: (data ?? null) as Record<string, unknown> | null,
        error: null,
      };
    },
    async recordHeartbeat(params) {
      const { data, error } = await adminClient.rpc(
        "record_device_heartbeat",
        params,
      );
      if (error) return { data: null, error: error.message };
      return {
        data: (data ?? null) as Record<string, unknown> | null,
        error: null,
      };
    },
    async rotateCredential(params) {
      const { data, error } = await adminClient.rpc(
        "rotate_device_credential",
        params,
      );
      if (error) return { data: null, error: error.message };
      return {
        data: (data ?? null) as Record<string, unknown> | null,
        error: null,
      };
    },
    async revokeDevice(params) {
      const { data, error } = await adminClient.rpc("revoke_device", params);
      if (error) return { data: null, error: error.message };
      return {
        data: (data ?? null) as Record<string, unknown> | null,
        error: null,
      };
    },
  };
}

if (import.meta.main) {
  const handler = createDeviceManagementHandler(createRuntimeDeps());
  Deno.serve(handler);
}
