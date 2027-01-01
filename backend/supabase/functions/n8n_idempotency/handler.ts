export type RpcCaller = (
  fnName: string,
  args: Record<string, unknown>,
) => Promise<{ data: unknown; error: { message: string } | null }>;

export interface IdempotencyHandlerDeps {
  expectedSecret: string;
  callRpc: RpcCaller;
}

const MAX_BODY_BYTES = 64 * 1024;
const MAX_IDEMPOTENCY_KEY_LEN = 200;
const MAX_PROVIDER_NAME_LEN = 64;
const MAX_PROVIDER_CALL_ID_LEN = 128;
const MAX_HOSPITAL_NAME_LEN = 200;
const MAX_HOSPITAL_PHONE_LEN = 40;
const MAX_DISPATCH_REF_LEN = 128;
const MAX_ERROR_INPUT_LEN = 2000;
const MAX_NOTIFICATION_IDS = 50;

const VALID_ACQUIRE_DECISIONS = new Set([
  "ACCEPT_NEW",
  "ACCEPT_RETRY",
  "DUPLICATE_COMPLETED",
  "DUPLICATE_IN_PROGRESS",
  "CONFLICT",
]);

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function jsonResponse(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json",
      "Cache-Control": "no-store",
    },
  });
}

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

function extractSecret(req: Request): string | null {
  const headerSecret = req.headers.get("x-aers-idempotency-secret")?.trim();
  if (headerSecret) {
    return headerSecret;
  }
  const authHeader = req.headers.get("Authorization");
  if (authHeader?.startsWith("Bearer ")) {
    const token = authHeader.slice(7).trim();
    return token || null;
  }
  return null;
}

function sanitizeError(message: string): string {
  return message
    .replace(/(https?:\/\/[^\s?#]+)\?[^\s#]*/gi, "$1?[REDACTED_QUERY]")
    .replace(
      /([?&](?:token|key|secret|auth|sig|signature|apikey|access_token)=)[^&\s]+/gi,
      "$1[REDACTED]",
    )
    .replace(/\+?\d[\d\s\-()]{6,}\d/g, "[REDACTED_PHONE]")
    .replace(/-?\d{1,3}\.\d{3,}/g, "[REDACTED_COORD]")
    .slice(0, 500);
}

function isPlainObject(val: unknown): val is Record<string, unknown> {
  return typeof val === "object" && val !== null && !Array.isArray(val);
}

function requireUuid(
  body: Record<string, unknown>,
  field: string,
): string | Response {
  const val = body[field];
  if (typeof val !== "string" || !UUID_PATTERN.test(val)) {
    return jsonResponse(
      { success: false, error: `Valid UUID is required for ${field}` },
      400,
    );
  }
  return val;
}

function requireBoundedString(
  body: Record<string, unknown>,
  field: string,
  maxLength: number,
): string | Response {
  const val = body[field];
  if (typeof val !== "string" || !val.trim()) {
    return jsonResponse(
      { success: false, error: `Non-empty string is required for ${field}` },
      400,
    );
  }
  const trimmed = val.trim();
  if (trimmed.length > maxLength) {
    return jsonResponse(
      {
        success: false,
        error: `${field} exceeds maximum length of ${maxLength}`,
      },
      400,
    );
  }
  return trimmed;
}

function optionalBoundedString(
  body: Record<string, unknown>,
  field: string,
  maxLength: number,
): string | null | Response {
  const val = body[field];
  if (val === undefined || val === null) {
    return null;
  }
  if (typeof val !== "string") {
    return jsonResponse(
      { success: false, error: `${field} must be a string` },
      400,
    );
  }
  const trimmed = val.trim();
  if (trimmed.length > maxLength) {
    return jsonResponse(
      {
        success: false,
        error: `${field} exceeds maximum length of ${maxLength}`,
      },
      400,
    );
  }
  return trimmed || null;
}

export function createIdempotencyHandler(
  deps: IdempotencyHandlerDeps,
): (req: Request) => Promise<Response> {
  return async (req: Request): Promise<Response> => {
    if (req.method !== "POST") {
      return jsonResponse(
        { success: false, error: "Method not allowed" },
        405,
      );
    }

    const providedSecret = extractSecret(req);
    if (!providedSecret) {
      return jsonResponse(
        { success: false, error: "Authentication required" },
        401,
      );
    }

    const authorized = await timingSafeEqualStrings(
      providedSecret,
      deps.expectedSecret,
    );
    if (!authorized) {
      return jsonResponse(
        { success: false, error: "Invalid credentials" },
        401,
      );
    }

    const contentLengthHeader = req.headers.get("content-length");
    if (contentLengthHeader) {
      const parsedLength = Number(contentLengthHeader);
      if (Number.isFinite(parsedLength) && parsedLength > MAX_BODY_BYTES) {
        return jsonResponse(
          { success: false, error: "Request body too large" },
          413,
        );
      }
    }

    let rawText: string;
    try {
      rawText = await req.text();
    } catch {
      return jsonResponse(
        { success: false, error: "Could not read request body" },
        400,
      );
    }

    if (new TextEncoder().encode(rawText).length > MAX_BODY_BYTES) {
      return jsonResponse(
        { success: false, error: "Request body too large" },
        413,
      );
    }

    let rawBody: unknown;
    try {
      rawBody = JSON.parse(rawText);
    } catch {
      return jsonResponse(
        { success: false, error: "Invalid JSON request body" },
        400,
      );
    }

    if (!isPlainObject(rawBody)) {
      return jsonResponse(
        { success: false, error: "Request body must be a JSON object" },
        400,
      );
    }

    const body = rawBody;
    const action = body.action;

    if (typeof action !== "string") {
      return jsonResponse(
        { success: false, error: "action is required" },
        400,
      );
    }

    try {
      switch (action) {
        case "acquire": {
          const eventId = requireUuid(body, "event_id");
          if (eventId instanceof Response) return eventId;
          const accidentId = requireUuid(body, "accident_id");
          if (accidentId instanceof Response) return accidentId;
          const idemKey = requireBoundedString(
            body,
            "idempotency_key",
            MAX_IDEMPOTENCY_KEY_LEN,
          );
          if (idemKey instanceof Response) return idemKey;

          const leaseSeconds = typeof body.lease_seconds === "number" &&
              Number.isInteger(body.lease_seconds)
            ? body.lease_seconds
            : 300;

          const { data, error } = await deps.callRpc(
            "acquire_n8n_webhook_execution",
            {
              p_event_id: eventId,
              p_idempotency_key: idemKey,
              p_accident_id: accidentId,
              p_lease_seconds: leaseSeconds,
            },
          );

          if (error) {
            return jsonResponse(
              {
                success: false,
                error: sanitizeError(error.message),
              },
              500,
            );
          }

          if (
            !isPlainObject(data) ||
            typeof data.decision !== "string" ||
            !VALID_ACQUIRE_DECISIONS.has(data.decision)
          ) {
            return jsonResponse(
              {
                success: false,
                error: "Invalid acquire decision from RPC",
              },
              502,
            );
          }

          if (
            (data.decision === "ACCEPT_NEW" ||
              data.decision === "ACCEPT_RETRY") &&
            (typeof data.execution_token !== "string" ||
              !UUID_PATTERN.test(data.execution_token))
          ) {
            return jsonResponse(
              {
                success: false,
                error: "Missing valid execution_token from RPC",
              },
              502,
            );
          }

          const status = data.decision === "DUPLICATE_IN_PROGRESS" ||
              data.decision === "CONFLICT"
            ? 409
            : 200;

          return jsonResponse(
            { ...data, success: status === 200 },
            status,
          );
        }

        case "claim_notifications": {
          const accidentId = requireUuid(body, "accident_id");
          if (accidentId instanceof Response) return accidentId;
          const executionToken = requireUuid(body, "execution_token");
          if (executionToken instanceof Response) return executionToken;

          const rawIds = body.notification_ids;
          if (
            !Array.isArray(rawIds) ||
            rawIds.length > MAX_NOTIFICATION_IDS ||
            rawIds.some(
              (id) => typeof id !== "string" || !UUID_PATTERN.test(id),
            )
          ) {
            return jsonResponse(
              {
                success: false,
                error:
                  `notification_ids must be an array of at most ${MAX_NOTIFICATION_IDS} UUIDs`,
              },
              400,
            );
          }

          const claimSeconds = typeof body.claim_seconds === "number" &&
              Number.isInteger(body.claim_seconds)
            ? body.claim_seconds
            : 120;

          const { data, error } = await deps.callRpc(
            "claim_eligible_notifications",
            {
              p_accident_id: accidentId,
              p_notification_ids: rawIds,
              p_execution_token: executionToken,
              p_claim_seconds: claimSeconds,
            },
          );

          if (error) {
            return jsonResponse(
              {
                success: false,
                error: sanitizeError(error.message),
              },
              500,
            );
          }

          if (
            !isPlainObject(data) ||
            typeof data.accepted !== "boolean" ||
            (data.accepted && !Array.isArray(data.notifications))
          ) {
            return jsonResponse(
              {
                success: false,
                error: "Invalid claim_notifications response from RPC",
              },
              502,
            );
          }

          const status = data.accepted ? 200 : 409;
          return jsonResponse(
            { ...data, success: status === 200 },
            status,
          );
        }

        case "begin_call": {
          const notificationId = requireUuid(body, "notification_id");
          if (notificationId instanceof Response) return notificationId;
          const executionToken = requireUuid(body, "execution_token");
          if (executionToken instanceof Response) return executionToken;
          const dispatchClaimToken = requireUuid(
            body,
            "dispatch_claim_token",
          );
          if (dispatchClaimToken instanceof Response) {
            return dispatchClaimToken;
          }

          const providerName = optionalBoundedString(
            body,
            "provider_name",
            MAX_PROVIDER_NAME_LEN,
          );
          if (providerName instanceof Response) return providerName;

          const { data, error } = await deps.callRpc(
            "begin_notification_provider_call",
            {
              p_notification_id: notificationId,
              p_execution_token: executionToken,
              p_dispatch_claim_token: dispatchClaimToken,
              p_provider_name: providerName ?? "simulated",
            },
          );

          if (error) {
            return jsonResponse(
              {
                success: false,
                error: sanitizeError(error.message),
              },
              500,
            );
          }

          if (
            !isPlainObject(data) ||
            typeof data.allowed !== "boolean" ||
            typeof data.already_initiated !== "boolean" ||
            (data.allowed && data.already_initiated)
          ) {
            return jsonResponse(
              {
                success: false,
                error: "Invalid begin_call response from RPC",
              },
              502,
            );
          }

          const status = data.allowed ? 200 : 409;
          return jsonResponse(
            { ...data, success: status === 200 },
            status,
          );
        }

        case "record_result": {
          const notificationId = requireUuid(body, "notification_id");
          if (notificationId instanceof Response) return notificationId;
          const executionToken = requireUuid(body, "execution_token");
          if (executionToken instanceof Response) return executionToken;
          const dispatchClaimToken = requireUuid(
            body,
            "dispatch_claim_token",
          );
          if (dispatchClaimToken instanceof Response) {
            return dispatchClaimToken;
          }

          const outcome = body.outcome;
          if (
            outcome !== "sent" &&
            outcome !== "failed_definite" &&
            outcome !== "uncertain_timeout"
          ) {
            return jsonResponse(
              {
                success: false,
                error:
                  "outcome must be sent, failed_definite, or uncertain_timeout",
              },
              400,
            );
          }

          const providerName = optionalBoundedString(
            body,
            "provider_name",
            MAX_PROVIDER_NAME_LEN,
          );
          if (providerName instanceof Response) return providerName;

          const effectiveProvider = (providerName ?? "simulated").toLowerCase();

          const providerCallId = optionalBoundedString(
            body,
            "provider_call_id",
            MAX_PROVIDER_CALL_ID_LEN,
          );
          if (providerCallId instanceof Response) return providerCallId;

          if (
            outcome === "sent" &&
            effectiveProvider !== "simulated" &&
            !providerCallId
          ) {
            return jsonResponse(
              {
                success: false,
                error:
                  `provider_call_id is required when outcome is sent for provider ${effectiveProvider}`,
              },
              400,
            );
          }

          const errorInput = optionalBoundedString(
            body,
            "error",
            MAX_ERROR_INPUT_LEN,
          );
          if (errorInput instanceof Response) return errorInput;

          const { data, error } = await deps.callRpc(
            "record_notification_dispatch_result",
            {
              p_notification_id: notificationId,
              p_execution_token: executionToken,
              p_dispatch_claim_token: dispatchClaimToken,
              p_outcome: outcome,
              p_provider_call_id: providerCallId,
              p_error: errorInput ? sanitizeError(errorInput) : null,
            },
          );

          if (error) {
            return jsonResponse(
              {
                success: false,
                error: sanitizeError(error.message),
              },
              500,
            );
          }

          if (!isPlainObject(data) || typeof data.updated !== "boolean") {
            return jsonResponse(
              {
                success: false,
                error: "Invalid record_result response from RPC",
              },
              502,
            );
          }

          const status = data.updated ? 200 : 409;
          return jsonResponse(
            { ...data, success: status === 200 },
            status,
          );
        }

        case "complete": {
          const idemKey = requireBoundedString(
            body,
            "idempotency_key",
            MAX_IDEMPOTENCY_KEY_LEN,
          );
          if (idemKey instanceof Response) return idemKey;
          const executionToken = requireUuid(body, "execution_token");
          if (executionToken instanceof Response) return executionToken;

          const { data, error } = await deps.callRpc(
            "complete_n8n_webhook_execution",
            {
              p_idempotency_key: idemKey,
              p_execution_token: executionToken,
            },
          );

          if (error) {
            return jsonResponse(
              {
                success: false,
                error: sanitizeError(error.message),
              },
              500,
            );
          }

          if (!isPlainObject(data) || typeof data.updated !== "boolean") {
            return jsonResponse(
              {
                success: false,
                error: "Invalid complete response from RPC",
              },
              502,
            );
          }

          const status = data.updated ? 200 : 409;
          return jsonResponse(
            { ...data, success: status === 200 },
            status,
          );
        }

        case "fail": {
          const idemKey = requireBoundedString(
            body,
            "idempotency_key",
            MAX_IDEMPOTENCY_KEY_LEN,
          );
          if (idemKey instanceof Response) return idemKey;
          const executionToken = requireUuid(body, "execution_token");
          if (executionToken instanceof Response) return executionToken;

          const errorInput = optionalBoundedString(
            body,
            "error",
            MAX_ERROR_INPUT_LEN,
          );
          if (errorInput instanceof Response) return errorInput;

          const { data, error } = await deps.callRpc(
            "fail_n8n_webhook_execution",
            {
              p_idempotency_key: idemKey,
              p_execution_token: executionToken,
              p_error: errorInput ? sanitizeError(errorInput) : null,
            },
          );

          if (error) {
            return jsonResponse(
              {
                success: false,
                error: sanitizeError(error.message),
              },
              500,
            );
          }

          if (!isPlainObject(data) || typeof data.updated !== "boolean") {
            return jsonResponse(
              {
                success: false,
                error: "Invalid fail response from RPC",
              },
              502,
            );
          }

          const status = data.updated ? 200 : 409;
          return jsonResponse(
            { ...data, success: status === 200 },
            status,
          );
        }

        case "find_hospitals": {
          const accidentId = requireUuid(body, "accident_id");
          if (accidentId instanceof Response) return accidentId;
          const executionToken = requireUuid(body, "execution_token");
          if (executionToken instanceof Response) return executionToken;

          const limit = typeof body.limit === "number" &&
              Number.isInteger(body.limit)
            ? body.limit
            : 3;

          const { data, error } = await deps.callRpc(
            "find_nearest_hospitals_for_accident",
            {
              p_accident_id: accidentId,
              p_execution_token: executionToken,
              p_limit: limit,
            },
          );

          if (error) {
            return jsonResponse(
              {
                success: false,
                error: sanitizeError(error.message),
              },
              500,
            );
          }

          if (
            !isPlainObject(data) ||
            typeof data.accepted !== "boolean" ||
            (data.accepted && !Array.isArray(data.hospitals))
          ) {
            return jsonResponse(
              {
                success: false,
                error: "Invalid find_hospitals response from RPC",
              },
              502,
            );
          }

          const status = data.accepted ? 200 : 409;
          return jsonResponse(
            { ...data, success: status === 200 },
            status,
          );
        }

        case "record_hospital": {
          const accidentId = requireUuid(body, "accident_id");
          if (accidentId instanceof Response) return accidentId;
          const executionToken = requireUuid(body, "execution_token");
          if (executionToken instanceof Response) return executionToken;
          const hospitalId = requireUuid(body, "hospital_id");
          if (hospitalId instanceof Response) return hospitalId;
          const hospitalName = requireBoundedString(
            body,
            "hospital_name",
            MAX_HOSPITAL_NAME_LEN,
          );
          if (hospitalName instanceof Response) return hospitalName;

          const outcome = body.outcome;
          if (
            outcome !== "accepted" &&
            outcome !== "acknowledged" &&
            outcome !== "no_answer" &&
            outcome !== "rejected" &&
            outcome !== "failed"
          ) {
            return jsonResponse(
              {
                success: false,
                error:
                  "outcome must be accepted, acknowledged, no_answer, rejected, or failed",
              },
              400,
            );
          }

          const hospitalPhone = optionalBoundedString(
            body,
            "hospital_phone",
            MAX_HOSPITAL_PHONE_LEN,
          );
          if (hospitalPhone instanceof Response) return hospitalPhone;

          const dispatchRef = optionalBoundedString(
            body,
            "dispatch_reference",
            MAX_DISPATCH_REF_LEN,
          );
          if (dispatchRef instanceof Response) return dispatchRef;

          const failureReason = optionalBoundedString(
            body,
            "failure_reason",
            MAX_ERROR_INPUT_LEN,
          );
          if (failureReason instanceof Response) return failureReason;

          const { data, error } = await deps.callRpc(
            "record_hospital_dispatch",
            {
              p_accident_id: accidentId,
              p_execution_token: executionToken,
              p_hospital_id: hospitalId,
              p_hospital_name: hospitalName,
              p_hospital_phone: hospitalPhone,
              p_outcome: outcome,
              p_dispatch_reference: dispatchRef,
              p_failure_reason: failureReason
                ? sanitizeError(failureReason)
                : null,
            },
          );

          if (error) {
            return jsonResponse(
              {
                success: false,
                error: sanitizeError(error.message),
              },
              500,
            );
          }

          if (!isPlainObject(data) || typeof data.updated !== "boolean") {
            return jsonResponse(
              {
                success: false,
                error: "Invalid record_hospital response from RPC",
              },
              502,
            );
          }

          const status = data.updated ? 200 : 409;
          return jsonResponse(
            { ...data, success: status === 200 },
            status,
          );
        }

        default:
          return jsonResponse(
            { success: false, error: "Unsupported action" },
            400,
          );
      }
    } catch (err) {
      console.error(
        "Unexpected n8n_idempotency error:",
        err instanceof Error ? sanitizeError(err.message) : "Unknown error",
      );
      return jsonResponse(
        { success: false, error: "Internal server error" },
        500,
      );
    }
  };
}
