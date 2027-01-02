import { createClient } from "@supabase/supabase-js";

const EVIDENCE_BUCKET = "evidence";

export interface DeletionJobRow {
  rider_id: string;
  claim_token: string | null;
  storage_cleaned: boolean;
  db_anonymized: boolean;
  auth_deleted: boolean;
}

export interface ReconcileDeletionsDeps {
  expectedSecret: string;
  claimPendingJobs: (
    batchSize: number,
    lockTimeoutSeconds: number,
  ) => Promise<{ jobs: DeletionJobRow[]; error: string | null }>;
  getEvidencePaths: (riderId: string) => Promise<string[]>;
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
  completeDeletionJob: (
    riderId: string,
    claimToken: string | null,
  ) => Promise<boolean>;
  failDeletionJob: (
    riderId: string,
    errorMessage: string,
    claimToken: string | null,
  ) => Promise<void>;
}

function timingSafeEqual(a: string, b: string): boolean {
  const enc = new TextEncoder();
  const ab = enc.encode(a);
  const bb = enc.encode(b);
  if (ab.length !== bb.length) {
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

export function createReconcileDeletionsHandler(deps: ReconcileDeletionsDeps) {
  return async function handleReconcileDeletions(
    req: Request,
  ): Promise<Response> {
    if (req.method !== "POST") {
      return jsonResponse({ error: "Method not allowed" }, 405);
    }

    const providedSecret = req.headers.get("X-AERS-Worker-Secret") ?? "";
    if (
      !deps.expectedSecret ||
      !providedSecret ||
      !timingSafeEqual(providedSecret, deps.expectedSecret)
    ) {
      return jsonResponse({ error: "Unauthorized" }, 401);
    }

    const { jobs, error } = await deps.claimPendingJobs(10, 300);
    if (error) {
      return jsonResponse({ error: "Failed to claim deletion jobs" }, 500);
    }

    let completed = 0;
    let failed = 0;

    for (const job of jobs) {
      try {
        if (!job.storage_cleaned) {
          const paths = await deps.getEvidencePaths(job.rider_id);
          const storageRes = await deps.removeStorageObjects(paths);
          if (!storageRes.ok) {
            await deps.failDeletionJob(
              job.rider_id,
              storageRes.error ?? "Storage cleanup failed",
              job.claim_token,
            );
            failed++;
            continue;
          }
          const marked = await deps.markStorageCleaned(job.rider_id);
          if (!marked) {
            await deps.failDeletionJob(
              job.rider_id,
              "Failed to mark storage_cleaned",
              job.claim_token,
            );
            failed++;
            continue;
          }
        }

        if (!job.db_anonymized) {
          const dbRes = await deps.finalizeDbDeletion(job.rider_id);
          if (dbRes.error || !dbRes.data || dbRes.data.updated === false) {
            await deps.failDeletionJob(
              job.rider_id,
              dbRes.error ?? String(dbRes.data?.reason ?? "DB cleanup failed"),
              job.claim_token,
            );
            failed++;
            continue;
          }
        }

        if (!job.auth_deleted) {
          const authRes = await deps.deleteAuthUser(job.rider_id);
          if (!authRes.ok) {
            await deps.failDeletionJob(
              job.rider_id,
              authRes.error ?? "Auth deletion failed",
              job.claim_token,
            );
            failed++;
            continue;
          }
        }

        const done = await deps.completeDeletionJob(
          job.rider_id,
          job.claim_token,
        );
        if (done) {
          completed++;
        } else {
          failed++;
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : "Unexpected error";
        await deps.failDeletionJob(job.rider_id, msg, job.claim_token);
        failed++;
      }
    }

    return jsonResponse({
      success: true,
      claimed: jobs.length,
      completed,
      failed,
    });
  };
}

function createRuntimeDeps(): ReconcileDeletionsDeps {
  const supabaseUrl = Deno.env.get("SUPABASE_URL") ?? "";
  const serviceRoleKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";
  const expectedSecret = Deno.env.get("ACCOUNT_DELETION_WORKER_SECRET") ?? "";

  if (!supabaseUrl || !serviceRoleKey || !expectedSecret) {
    throw new Error("Missing required Supabase or worker secret env vars");
  }

  const adminClient = createClient(supabaseUrl, serviceRoleKey, {
    auth: { persistSession: false, autoRefreshToken: false },
  });

  return {
    expectedSecret,
    async claimPendingJobs(batchSize: number, lockTimeoutSeconds: number) {
      const { data, error } = await adminClient.rpc(
        "claim_pending_account_deletions",
        {
          p_batch_size: batchSize,
          p_lock_timeout_seconds: lockTimeoutSeconds,
        },
      );
      if (error) {
        return { jobs: [], error: error.message };
      }
      return {
        jobs: Array.isArray(data) ? (data as DeletionJobRow[]) : [],
        error: null,
      };
    },
    async getEvidencePaths(riderId: string) {
      const { data } = await adminClient
        .from("evidence")
        .select("storage_path")
        .eq("rider_id", riderId);
      if (!Array.isArray(data)) {
        return [];
      }
      return data
        .map((row) =>
          typeof row.storage_path === "string" ? row.storage_path : ""
        )
        .filter((p) => p.length > 0);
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
    async completeDeletionJob(riderId: string, claimToken: string | null) {
      const { data, error } = await adminClient.rpc(
        "complete_account_deletion_job",
        { p_rider_id: riderId, p_claim_token: claimToken },
      );
      return !error && data === true;
    },
    async failDeletionJob(
      riderId: string,
      errorMessage: string,
      claimToken: string | null,
    ) {
      await adminClient.rpc("fail_account_deletion_job", {
        p_rider_id: riderId,
        p_error: errorMessage.slice(0, 500),
        p_claim_token: claimToken,
      });
    },
  };
}

if (import.meta.main) {
  const handler = createReconcileDeletionsHandler(createRuntimeDeps());
  Deno.serve(handler);
}
