import { createClient } from "@supabase/supabase-js";

const MAX_BODY_BYTES = 8_192;

export interface DeactivateAccountDeps {
  authenticateRider: (
    authHeader: string | null,
  ) => Promise<{ userId: string | null; error?: string }>;
  setAccountStatus: (params: {
    p_rider_id: string;
    p_target_status: "deactivated";
    p_cancel_active: boolean;
  }) => Promise<{ data: Record<string, unknown> | null; error: string | null }>;
  signOutUser?: (userId: string) => Promise<void>;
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

export function createDeactivateAccountHandler(deps: DeactivateAccountDeps) {
  return async function handleDeactivateAccount(
    req: Request,
  ): Promise<Response> {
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

    const rawBody = await req.text();
    if (new TextEncoder().encode(rawBody).length > MAX_BODY_BYTES) {
      return jsonResponse({ error: "Request body too large" }, 413);
    }

    let cancelActive = false;
    if (rawBody.trim().length > 0) {
      try {
        const parsed = JSON.parse(rawBody);
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
          return jsonResponse({ error: "Invalid JSON body" }, 400);
        }
        const rawCancel = (parsed as Record<string, unknown>).cancel_active;
        if (rawCancel !== undefined && typeof rawCancel !== "boolean") {
          return jsonResponse(
            { error: "cancel_active must be a boolean" },
            400,
          );
        }
        cancelActive = rawCancel === true;
      } catch {
        return jsonResponse({ error: "Invalid JSON body" }, 400);
      }
    }

    const { data, error } = await deps.setAccountStatus({
      p_rider_id: authResult.userId,
      p_target_status: "deactivated",
      p_cancel_active: cancelActive,
    });

    if (error || !data) {
      return jsonResponse({ error: "Failed to deactivate account" }, 500);
    }

    if (data.updated === false) {
      const reason = String(data.reason ?? "UNKNOWN");
      const status = reason === "RIDER_NOT_FOUND" ? 404 : 409;
      return jsonResponse(
        { error: "Account cannot be deactivated", reason },
        status,
      );
    }

    if (deps.signOutUser) {
      await deps.signOutUser(authResult.userId);
    }

    return jsonResponse({
      success: true,
      account_status: data.account_status ?? "deactivated",
    });
  };
}

function createRuntimeDeps(): DeactivateAccountDeps {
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
    async setAccountStatus(params) {
      const { data, error } = await adminClient.rpc(
        "set_rider_account_status",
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
    async signOutUser(userId: string) {
      await adminClient.auth.admin.signOut(userId, "global").catch(() => {});
    },
  };
}

if (import.meta.main) {
  const handler = createDeactivateAccountHandler(createRuntimeDeps());
  Deno.serve(handler);
}
