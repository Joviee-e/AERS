/**
 * AERS Outbox Notification Worker
 *
 * Webhook Contract for n8n (Person 4):
 * - Headers:
 *   - X-AERS-Event-Id: Outbox event UUID (stable per outbox job).
 *   - X-AERS-Idempotency-Key: Stable idempotency key (`emergency:<accident_id>:voice_call:v1`).
 *   - X-AERS-Timestamp: Unix epoch seconds string.
 *   - X-AERS-Signature: `sha256=<hex>` HMAC-SHA256 over `${timestamp}.${event_id}.${rawBody}`.
 * - Idempotency Requirement:
 *   - n8n MUST deduplicate by `X-AERS-Event-Id` / `X-AERS-Idempotency-Key` (and `event_id` /
 *     `idempotency_key` in the JSON body). Repeated deliveries of the same event ID or
 *     idempotency key (e.g., after a timeout or retry) MUST NOT initiate duplicate calls.
 */
import { createClient } from "@supabase/supabase-js";
import { sanitizeErrorMessage } from "./sanitize.ts";

const DEFAULT_BATCH_SIZE = 10;
const MAX_BATCH_SIZE = 10;
const WEBHOOK_TIMEOUT_MS = 10_000;
const LOCK_TIMEOUT_SECONDS = 300;
const BASE_BACKOFF_SECONDS = 30;
const MAX_BACKOFF_SECONDS = 3600;

interface OutboxJob {
    id: string;
    accident_id: string;
    event_type: string;
    notification_ids: string[];
    idempotency_key: string;
    status: "pending" | "processing" | "delivered" | "failed";
    attempts: number;
    max_attempts: number;
    next_attempt_at: string;
    locked_at: string | null;
    claim_token: string | null;
    delivered_at: string | null;
    last_error: string | null;
    created_at: string;
    updated_at: string;
}

interface AccidentEventRow {
    id: string;
    rider_id: string;
    latitude: number;
    longitude: number;
    location_accuracy: number | null;
    severity: string;
    status: string;
    detected_at: string;
}

interface RiderRow {
    id: string;
    full_name: string;
}

interface EmergencyNotificationRow {
    id: string;
    recipient_type: string;
    recipient_name: string;
    recipient_phone: string | null;
    notification_type: string;
    status: string;
}

interface JobOutcome {
    outbox_id: string;
    accident_id: string;
    outcome: "delivered" | "retry_scheduled" | "failed" | "lease_lost";
    http_status?: number;
    error?: string;
}

function jsonResponse(data: unknown, status = 200): Response {
    return new Response(JSON.stringify(data), {
        status,
        headers: {
            "Content-Type": "application/json",
            "Cache-Control": "no-store",
        },
    });
}

/**
 * Constant-time string comparison using SHA-256 digests so secret lengths
 * and byte differences are not leaked via timing.
 */
async function timingSafeEqualStrings(a: string, b: string): Promise<boolean> {
    const encoder = new TextEncoder();
    const [hashA, hashB] = await Promise.all([
        crypto.subtle.digest("SHA-256", encoder.encode(a)),
        crypto.subtle.digest("SHA-256", encoder.encode(b)),
    ]);

    const bytesA = new Uint8Array(hashA);
    const bytesB = new Uint8Array(hashB);

    let diff = 0;
    for (let i = 0; i < bytesA.length; i++) {
        diff |= bytesA[i] ^ bytesB[i];
    }
    return diff === 0;
}

/**
 * Compute HMAC-SHA256 hex signature over the exact transmitted string.
 */
async function signPayloadHmacSha256(
    secret: string,
    message: string,
): Promise<string> {
    const encoder = new TextEncoder();
    const key = await crypto.subtle.importKey(
        "raw",
        encoder.encode(secret),
        { name: "HMAC", hash: "SHA-256" },
        false,
        ["sign"],
    );

    const signatureBuffer = await crypto.subtle.sign(
        "HMAC",
        key,
        encoder.encode(message),
    );

    const signatureBytes = new Uint8Array(signatureBuffer);
    return Array.from(signatureBytes)
        .map((byte) => byte.toString(16).padStart(2, "0"))
        .join("");
}

/**
 * Extract worker secret from either `x-worker-secret` or `Authorization: Bearer <secret>`.
 */
function extractWorkerSecret(req: Request): string | null {
    const headerSecret = req.headers.get("x-worker-secret")?.trim();
    if (headerSecret) {
        return headerSecret;
    }

    const authHeader = req.headers.get("Authorization");
    if (authHeader?.startsWith("Bearer ")) {
        const bearerToken = authHeader.slice(7).trim();
        return bearerToken || null;
    }

    return null;
}

/**
 * Parse optional JSON body for batch_size.
 */
async function parseBatchSize(req: Request): Promise<number> {
    const rawText = await req.text();
    if (!rawText.trim()) {
        return DEFAULT_BATCH_SIZE;
    }

    let parsed: unknown;
    try {
        parsed = JSON.parse(rawText);
    } catch {
        throw new Error("Invalid JSON request body");
    }

    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
        throw new Error("Request body must be a JSON object");
    }

    if (!("batch_size" in parsed) || parsed.batch_size === undefined) {
        return DEFAULT_BATCH_SIZE;
    }

    const rawBatchSize = parsed.batch_size;
    if (
        typeof rawBatchSize !== "number" ||
        !Number.isInteger(rawBatchSize) ||
        rawBatchSize < 1 ||
        rawBatchSize > MAX_BATCH_SIZE
    ) {
        throw new Error(
            `batch_size must be an integer between 1 and ${MAX_BATCH_SIZE}`,
        );
    }

    return rawBatchSize;
}

Deno.serve(async (req: Request): Promise<Response> => {
    if (req.method !== "POST") {
        return jsonResponse(
            { success: false, error: "Method not allowed" },
            405,
        );
    }

    try {
        // 1. Read server-side configuration (never exposed to clients)
        const supabaseUrl = Deno.env.get("SUPABASE_URL");
        const serviceRoleKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
        const workerSecret = Deno.env.get("NOTIFICATION_WORKER_SECRET");
        const n8nWebhookUrl = Deno.env.get("N8N_WEBHOOK_URL");
        const n8nWebhookSecret = Deno.env.get("N8N_WEBHOOK_SECRET");

        if (
            !supabaseUrl ||
            !serviceRoleKey ||
            !workerSecret ||
            !n8nWebhookUrl ||
            !n8nWebhookSecret
        ) {
            console.error("Missing required worker environment configuration");
            return jsonResponse(
                { success: false, error: "Server configuration incomplete" },
                500,
            );
        }

        let parsedWebhookUrl: URL;
        try {
            parsedWebhookUrl = new URL(n8nWebhookUrl);
            if (parsedWebhookUrl.protocol !== "https:") {
                throw new Error("N8N_WEBHOOK_URL must use HTTPS");
            }
        } catch {
            console.error("Invalid N8N_WEBHOOK_URL configuration (HTTPS required)");
            return jsonResponse(
                { success: false, error: "Server configuration invalid" },
                500,
            );
        }

        // 2. Authenticate worker caller with constant-time secret check
        const providedSecret = extractWorkerSecret(req);
        if (!providedSecret) {
            return jsonResponse(
                { success: false, error: "Worker authentication required" },
                401,
            );
        }

        const isAuthorized = await timingSafeEqualStrings(
            providedSecret,
            workerSecret,
        );
        if (!isAuthorized) {
            return jsonResponse(
                { success: false, error: "Invalid worker credentials" },
                401,
            );
        }

        // 3. Validate request body
        let batchSize: number;
        try {
            batchSize = await parseBatchSize(req);
        } catch (err) {
            const msg = err instanceof Error ? err.message : "Invalid request";
            return jsonResponse({ success: false, error: msg }, 400);
        }

        // 4. Create privileged server-side Supabase client
        const admin = createClient(supabaseUrl, serviceRoleKey, {
            auth: {
                persistSession: false,
                autoRefreshToken: false,
            },
        });

        // 5. Atomically claim due jobs using FOR UPDATE SKIP LOCKED
        const { data: claimedJobs, error: claimError } = await admin.rpc(
            "claim_notification_outbox_jobs",
            {
                p_batch_size: batchSize,
                p_lock_timeout_seconds: LOCK_TIMEOUT_SECONDS,
            },
        );

        if (claimError) {
            console.error(
                "Failed to claim notification outbox jobs:",
                sanitizeErrorMessage(claimError.message),
            );
            return jsonResponse(
                { success: false, error: "Failed to claim notification jobs" },
                500,
            );
        }

        const jobs = (claimedJobs ?? []) as OutboxJob[];
        if (jobs.length === 0) {
            return jsonResponse({
                success: true,
                claimed: 0,
                delivered: 0,
                retried: 0,
                failed: 0,
                lease_lost: 0,
                results: [],
            });
        }

        // 6. Process each claimed job
        const results: JobOutcome[] = [];
        let deliveredCount = 0;
        let retriedCount = 0;
        let failedCount = 0;
        let leaseLostCount = 0;

        for (const job of jobs) {
            if (!job.claim_token) {
                console.error(
                    `Claimed outbox job missing claim_token outbox_id=${job.id}`,
                );
                leaseLostCount++;
                results.push({
                    outbox_id: job.id,
                    accident_id: job.accident_id,
                    outcome: "lease_lost",
                    error: "Missing claim_token on claimed job",
                });
                continue;
            }

            const claimToken = job.claim_token;

            const recordFailure = async (
                reason: string,
                permanent = false,
                httpStatus?: number,
            ): Promise<void> => {
                const safeReason = sanitizeErrorMessage(reason);
                console.error(
                    `Outbox delivery failure outbox_id=${job.id} accident_id=${job.accident_id} attempt=${job.attempts} permanent=${permanent} reason="${safeReason}"`,
                );

                const { data: failResult, error: failRpcError } = await admin.rpc(
                    "fail_notification_outbox_job",
                    {
                        p_outbox_id: job.id,
                        p_claim_token: claimToken,
                        p_error: safeReason,
                        p_base_backoff_seconds: BASE_BACKOFF_SECONDS,
                        p_max_backoff_seconds: MAX_BACKOFF_SECONDS,
                        p_permanent: permanent,
                    },
                );

                if (failRpcError) {
                    console.error(
                        `Failed to update outbox failure state outbox_id=${job.id}:`,
                        sanitizeErrorMessage(failRpcError.message),
                    );
                }

                const wasUpdated =
                    failResult &&
                    typeof failResult === "object" &&
                    "updated" in failResult &&
                    failResult.updated === true;

                if (!wasUpdated) {
                    console.warn(
                        `Outbox failure update rejected (stale claim token) outbox_id=${job.id}`,
                    );
                    leaseLostCount++;
                    results.push({
                        outbox_id: job.id,
                        accident_id: job.accident_id,
                        outcome: "lease_lost",
                        ...(httpStatus !== undefined
                            ? { http_status: httpStatus }
                            : {}),
                        error: "Claim lease lost before failure could be recorded",
                    });
                    return;
                }

                const finalStatus =
                    failResult &&
                    typeof failResult === "object" &&
                    "status" in failResult &&
                    failResult.status === "failed"
                        ? "failed"
                        : "retry_scheduled";

                if (finalStatus === "failed") {
                    failedCount++;
                } else {
                    retriedCount++;
                }

                results.push({
                    outbox_id: job.id,
                    accident_id: job.accident_id,
                    outcome: finalStatus,
                    ...(httpStatus !== undefined ? { http_status: httpStatus } : {}),
                    error: safeReason,
                });
            };

            try {
                // 6a. Fetch accident record
                const { data: accident, error: accidentError } = await admin
                    .from("accident_events")
                    .select(
                        "id, rider_id, latitude, longitude, location_accuracy, severity, status, detected_at",
                    )
                    .eq("id", job.accident_id)
                    .maybeSingle<AccidentEventRow>();

                if (accidentError) {
                    await recordFailure(
                        `Database error loading accident: ${accidentError.message}`,
                    );
                    continue;
                }

                if (!accident) {
                    await recordFailure("Accident record not found", true);
                    continue;
                }

                if (
                    accident.status === "resolved" ||
                    accident.status === "false_alarm"
                ) {
                    await recordFailure(
                        `Skipped: accident status is ${accident.status}`,
                        true,
                    );
                    continue;
                }

                // 6b. Fetch minimal rider profile
                const { data: rider, error: riderError } = await admin
                    .from("riders")
                    .select("id, full_name")
                    .eq("id", accident.rider_id)
                    .maybeSingle<RiderRow>();

                if (riderError) {
                    await recordFailure(
                        `Database error loading rider: ${riderError.message}`,
                    );
                    continue;
                }

                // 6c. Fetch linked emergency notification records
                if (!job.notification_ids || job.notification_ids.length === 0) {
                    await recordFailure(
                        "Outbox job has no linked notification IDs",
                        true,
                    );
                    continue;
                }

                const { data: notifications, error: notifError } = await admin
                    .from("emergency_notifications")
                    .select(
                        "id, recipient_type, recipient_name, recipient_phone, notification_type, status",
                    )
                    .eq("accident_id", job.accident_id)
                    .in("id", job.notification_ids)
                    .returns<EmergencyNotificationRow[]>();

                if (notifError) {
                    await recordFailure(
                        `Database error loading notifications: ${notifError.message}`,
                    );
                    continue;
                }

                const actionableNotifications = (notifications ?? []).filter(
                    (n) => n.status === "pending" || n.status === "queued",
                );

                if (actionableNotifications.length === 0) {
                    await recordFailure(
                        "No pending or queued notifications found for outbox job",
                        true,
                    );
                    continue;
                }

                // 6d. Build minimum necessary payload for n8n
                const timestampSeconds = Math.floor(Date.now() / 1000).toString();
                const payload = {
                    event_id: job.id,
                    event_type: job.event_type,
                    idempotency_key: job.idempotency_key,
                    attempt: job.attempts,
                    timestamp: timestampSeconds,
                    accident: {
                        id: accident.id,
                        severity: accident.severity,
                        status: accident.status,
                        detected_at: accident.detected_at,
                        location: {
                            latitude: accident.latitude,
                            longitude: accident.longitude,
                            accuracy_meters: accident.location_accuracy,
                        },
                    },
                    rider: rider
                        ? {
                              id: rider.id,
                              full_name: rider.full_name,
                          }
                        : null,
                    notifications: actionableNotifications.map((n) => ({
                        notification_id: n.id,
                        recipient_type: n.recipient_type,
                        recipient_name: n.recipient_name,
                        recipient_phone: n.recipient_phone,
                        notification_type: n.notification_type,
                    })),
                };

                // 6e. Sign the exact transmitted body with HMAC-SHA256
                const rawBody = JSON.stringify(payload);
                const signedMessage = `${timestampSeconds}.${job.id}.${rawBody}`;
                const signatureHex = await signPayloadHmacSha256(
                    n8nWebhookSecret,
                    signedMessage,
                );

                // 6f. Transmit to n8n with timeout
                const controller = new AbortController();
                const timeoutId = setTimeout(
                    () => controller.abort(),
                    WEBHOOK_TIMEOUT_MS,
                );

                let webhookResponse: Response;
                try {
                    webhookResponse = await fetch(parsedWebhookUrl.toString(), {
                        method: "POST",
                        headers: {
                            "Content-Type": "application/json",
                            "X-AERS-Event-Id": job.id,
                            "X-AERS-Idempotency-Key": job.idempotency_key,
                            "X-AERS-Timestamp": timestampSeconds,
                            "X-AERS-Signature": `sha256=${signatureHex}`,
                        },
                        body: rawBody,
                        signal: controller.signal,
                    });
                } finally {
                    clearTimeout(timeoutId);
                }

                if (!webhookResponse.ok) {
                    await recordFailure(
                        `n8n webhook rejected request with HTTP ${webhookResponse.status}`,
                        false,
                        webhookResponse.status,
                    );
                    continue;
                }

                // 6g. Mark outbox job as delivered to n8n (NOT as completed voice calls)
                const { data: completed, error: completeError } = await admin.rpc(
                    "complete_notification_outbox_job",
                    {
                        p_outbox_id: job.id,
                        p_claim_token: claimToken,
                    },
                );

                if (completeError) {
                    console.error(
                        `Webhook accepted but RPC failed marking outbox delivered outbox_id=${job.id}:`,
                        sanitizeErrorMessage(completeError.message),
                    );
                    await recordFailure(
                        "Failed to persist outbox delivery state after webhook acceptance",
                        false,
                        webhookResponse.status,
                    );
                    continue;
                }

                if (!completed) {
                    console.warn(
                        `Outbox completion rejected (stale claim token) outbox_id=${job.id}`,
                    );
                    leaseLostCount++;
                    results.push({
                        outbox_id: job.id,
                        accident_id: job.accident_id,
                        outcome: "lease_lost",
                        http_status: webhookResponse.status,
                        error: "Claim lease lost before completion could be recorded",
                    });
                    continue;
                }

                deliveredCount++;
                results.push({
                    outbox_id: job.id,
                    accident_id: job.accident_id,
                    outcome: "delivered",
                    http_status: webhookResponse.status,
                });
            } catch (err) {
                const isTimeout =
                    err instanceof DOMException && err.name === "AbortError";
                const reason = isTimeout
                    ? `n8n webhook request timed out after ${WEBHOOK_TIMEOUT_MS}ms`
                    : err instanceof Error
                      ? `Webhook dispatch error: ${err.message}`
                      : "Unexpected webhook dispatch error";

                await recordFailure(reason, false);
            }
        }

        return jsonResponse({
            success: true,
            claimed: jobs.length,
            delivered: deliveredCount,
            retried: retriedCount,
            failed: failedCount,
            lease_lost: leaseLostCount,
            results,
        });
    } catch (error) {
        console.error(
            "Unexpected process_notification_queue error:",
            error instanceof Error ? sanitizeErrorMessage(error.message) : "Unknown error",
        );

        return jsonResponse(
            {
                success: false,
                error: "Internal server error",
            },
            500,
        );
    }
});
