import { createClient } from "@supabase/supabase-js";

const EVIDENCE_BUCKET = "evidence";

export interface DeleteAccountDeps {
  authenticateRider: (
    authHeader: string | null,
  ) => Promise<{ userId: string | null; error?: string }>;
  beginDeletion: (
    riderId: string,
  ) => Promise<{ data: Record<string, unknown> | null; error: string | null }>;
  removeStorageObjects: (
    paths: string[],
  ) => Promise<{ ok: boolean; error?: string }>;
  markStorageCleaned: (riderId: string) => Promise<boolean>;
  finalizeDbDeletion: (
    riderId: string,
  ) => Promise<{ data: Record<string, unknown> | null; error: string | null }>;
  deleteAuthUser: (
    riderId: string,
  ) => Promise<{ ok: boolean; error?: string }>;
  completeDeletionJob: (riderId: string) => Promise<boolean>;
  failDeletionJob: (riderId: string, errorMessage: string) => Promise<void>;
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

export function createDeleteAccountHandler(deps: DeleteAccountDeps) {
  return async function handleDeleteAccount(req: Request): Promise<Response> {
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
    const beginResult = await deps.beginDeletion(riderId);
    if (beginResult.error || !beginResult.data) {
      return jsonResponse(
        { error: "Failed to initiate account deletion" },
        500,
      );
    }

    const job = beginResult.data;
    const rawPaths = Array.isArray(job.evidence_paths)
      ? job.evidence_paths.filter((p): p is string =>
        typeof p === "string" && p.length > 0
      )
      : [];

    if (job.storage_cleaned !== true) {
      const storageRes = await deps.removeStorageObjects(rawPaths);
      if (!storageRes.ok) {
        const msg = storageRes.error ?? "Storage cleanup failed";
        await deps.failDeletionJob(riderId, msg);
        return jsonResponse(
          {
            success: false,
            status: "pending_reconciliation",
            error: "Storage cleanup failed; deletion queued for reconciliation",
          },
          500,
        );
      }
      const marked = await deps.markStorageCleaned(riderId);
      if (!marked) {
        await deps.failDeletionJob(
          riderId,
          "Failed to mark storage_cleaned",
        );
        return jsonResponse(
          { error: "Failed to record storage cleanup" },
          500,
        );
      }
    }

    if (job.db_anonymized !== true) {
      const dbRes = await deps.finalizeDbDeletion(riderId);
      if (dbRes.error || !dbRes.data || dbRes.data.updated === false) {
        const msg = dbRes.error ??
          String(dbRes.data?.reason ?? "DB anonymization failed");
        await deps.failDeletionJob(riderId, msg);
        return jsonResponse(
          {
            success: false,
            status: "pending_reconciliation",
            error:
              "Database cleanup failed; deletion queued for reconciliation",
          },
          500,
        );
      }
    }

    if (job.auth_deleted !== true) {
      const authDelRes = await deps.deleteAuthUser(riderId);
      if (!authDelRes.ok) {
        const msg = authDelRes.error ?? "Auth user deletion failed";
        await deps.failDeletionJob(riderId, msg);
        return jsonResponse(
          {
            success: false,
            status: "pending_reconciliation",
            error: "Auth deletion failed; deletion queued for reconciliation",
          },
          500,
        );
      }
    }

    await deps.completeDeletionJob(riderId);

    return jsonResponse({
      success: true,
      status: "completed",
      rider_id: riderId,
    });
  };
}

function createRuntimeDeps(): DeleteAccountDeps {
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
    async beginDeletion(riderId: string) {
      const { data, error } = await adminClient.rpc(
        "begin_rider_account_deletion",
        { p_rider_id: riderId },
      );
      if (error) {
        return { data: null, error: error.message };
      }
      return {
        data: (data ?? null) as Record<string, unknown> | null,
        error: null,
      };
    },
    async removeStorageObjects(paths: string[]) {
      if (paths.length === 0) {
        return { ok: true };
      }
      const { error } = await adminClient.storage
        .from(EVIDENCE_BUCKET)
        .remove(paths);
      if (error) {
        const msg = error.message.toLowerCase();
        if (msg.includes("not found") || msg.includes("bucket")) {
          return { ok: true };
        }
        return { ok: false, error: error.message };
      }
      return { ok: true };
    },
    async markStorageCleaned(riderId: string) {
      const { data, error } = await adminClient.rpc(
        "mark_account_deletion_storage_cleaned",
        { p_rider_id: riderId },
      );
      return !error && data === true;
    },
    async finalizeDbDeletion(riderId: string) {
      const { data, error } = await adminClient.rpc(
        "finalize_rider_db_deletion",
        { p_rider_id: riderId },
      );
      if (error) {
        return { data: null, error: error.message };
      }
      return {
        data: (data ?? null) as Record<string, unknown> | null,
        error: null,
      };
    },
    async deleteAuthUser(riderId: string) {
      const { error } = await adminClient.auth.admin.deleteUser(riderId);
      if (error) {
        const msg = error.message.toLowerCase();
        if (error.status === 404 || msg.includes("not found")) {
          return { ok: true };
        }
        return { ok: false, error: error.message };
      }
      return { ok: true };
    },
    async completeDeletionJob(riderId: string) {
      const { data, error } = await adminClient.rpc(
        "complete_account_deletion_job",
        { p_rider_id: riderId, p_claim_token: null },
      );
      return !error && data === true;
    },
    async failDeletionJob(riderId: string, errorMessage: string) {
      await adminClient.rpc("fail_account_deletion_job", {
        p_rider_id: riderId,
        p_error: errorMessage.slice(0, 500),
        p_claim_token: null,
      });
    },
  };
}

if (import.meta.main) {
  const handler = createDeleteAccountHandler(createRuntimeDeps());
  Deno.serve(handler);
}
