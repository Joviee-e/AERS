import { createIdempotencyHandler, type RpcCaller } from "./handler.ts";

interface SimExecution {
  id: string;
  event_id: string;
  idempotency_key: string;
  accident_id: string;
  status: "processing" | "completed" | "failed";
  execution_token: string | null;
  attempt_count: number;
  lease_expires_at: number | null;
}

interface SimNotification {
  id: string;
  accident_id: string;
  status: "pending" | "queued" | "attempting" | "sent" | "failed";
  attempts: number;
  dispatch_claim_token: string | null;
  dispatch_claim_expires_at: number | null;
  outcome_uncertain: boolean;
}

interface SimCallAttempt {
  id: string;
  notification_id: string;
  attempt_number: number;
  call_status: "initiated" | "ringing" | "answered" | "failed";
  ended_at: number | null;
  provider_call_id: string | null;
  provider_idempotency_key: string;
  dispatch_claim_token: string;
}

interface SimHospitalDispatch {
  id: string;
  accident_id: string;
  hospital_id: string;
  hospital_name: string;
  dispatch_status: "accepted" | "acknowledged" | "rejected" | "failed";
  failure_reason: string | null;
}

const SIM_HOSPITALS = [
  {
    id: "88888888-8888-8888-8888-888888888881",
    hospital_name: "North General Hospital",
    emergency_phone: "+10000000001",
    distance_meters: 1200,
  },
  {
    id: "88888888-8888-8888-8888-888888888882",
    hospital_name: "West Trauma Center",
    emergency_phone: "+10000000002",
    distance_meters: 2400,
  },
  {
    id: "88888888-8888-8888-8888-888888888883",
    hospital_name: "East Medical Institute",
    emergency_phone: "+10000000003",
    distance_meters: 4100,
  },
];

function assert(cond: boolean, msg: string): void {
  if (!cond) throw new Error(`Assertion failed: ${msg}`);
}

/**
 * In-memory atomic simulation of the 6 PostgreSQL RPCs for unit/concurrency testing
 * when local PostgreSQL/Docker is unavailable.
 */
function createSimulatedRpc(seedNotifications: SimNotification[]) {
  let nowMs = 1_700_000_000_000;
  const executions: SimExecution[] = [];
  const notifications = seedNotifications.map((n) => ({ ...n }));
  const callAttempts: SimCallAttempt[] = [];
  const hospitalDispatches: SimHospitalDispatch[] = [];

  const advanceMs = (ms: number) => {
    nowMs += ms;
  };

  const callRpc: RpcCaller = async (fnName, args) => {
    await Promise.resolve();
    switch (fnName) {
      case "acquire_n8n_webhook_execution": {
        const eventId = args.p_event_id as string;
        const idemKey = args.p_idempotency_key as string;
        const accidentId = args.p_accident_id as string;
        const leaseSec = (args.p_lease_seconds as number) ?? 300;
        const token = crypto.randomUUID();
        const leaseExp = nowMs + leaseSec * 1000;

        const matches = executions.filter(
          (e) => e.idempotency_key === idemKey || e.event_id === eventId,
        );
        if (matches.length === 0) {
          const id = crypto.randomUUID();
          executions.push({
            id,
            event_id: eventId,
            idempotency_key: idemKey,
            accident_id: accidentId,
            status: "processing",
            execution_token: token,
            attempt_count: 1,
            lease_expires_at: leaseExp,
          });
          return {
            data: {
              decision: "ACCEPT_NEW",
              execution_id: id,
              execution_token: token,
              attempt_count: 1,
            },
            error: null,
          };
        }

        if (matches.length > 1) {
          return {
            data: {
              decision: "CONFLICT",
              reason:
                "Ambiguous identifier conflict: event_id and idempotency_key match different executions",
            },
            error: null,
          };
        }

        const existing = matches[0];
        if (
          existing.event_id !== eventId ||
          existing.idempotency_key !== idemKey ||
          existing.accident_id !== accidentId
        ) {
          return {
            data: {
              decision: "CONFLICT",
              reason:
                "Identifier conflict: event_id, idempotency_key, and accident_id mismatch",
              execution_id: existing.id,
            },
            error: null,
          };
        }

        if (existing.status === "completed") {
          return {
            data: {
              decision: "DUPLICATE_COMPLETED",
              execution_id: existing.id,
              attempt_count: existing.attempt_count,
            },
            error: null,
          };
        }

        if (
          existing.status === "processing" &&
          existing.lease_expires_at !== null &&
          existing.lease_expires_at > nowMs
        ) {
          return {
            data: {
              decision: "DUPLICATE_IN_PROGRESS",
              execution_id: existing.id,
              attempt_count: existing.attempt_count,
            },
            error: null,
          };
        }

        existing.status = "processing";
        existing.execution_token = token;
        existing.attempt_count += 1;
        existing.lease_expires_at = leaseExp;
        return {
          data: {
            decision: "ACCEPT_RETRY",
            execution_id: existing.id,
            execution_token: token,
            attempt_count: existing.attempt_count,
          },
          error: null,
        };
      }

      case "claim_eligible_notifications": {
        const accidentId = args.p_accident_id as string;
        const ids = args.p_notification_ids as string[];
        const execToken = args.p_execution_token as string;
        const claimSec = (args.p_claim_seconds as number) ?? 120;

        const exec = executions.find(
          (e) =>
            e.accident_id === accidentId &&
            e.execution_token === execToken &&
            e.status === "processing" &&
            e.lease_expires_at !== null &&
            e.lease_expires_at > nowMs,
        );
        if (!exec) {
          return {
            data: { accepted: false, reason: "LEASE_LOST", notifications: [] },
            error: null,
          };
        }

        for (const n of notifications) {
          if (
            n.accident_id === accidentId &&
            ids.includes(n.id) &&
            n.status === "attempting" &&
            !n.outcome_uncertain &&
            n.dispatch_claim_expires_at !== null &&
            n.dispatch_claim_expires_at <= nowMs
          ) {
            const hasOpenAttempt = callAttempts.some(
              (ca) =>
                ca.notification_id === n.id &&
                (ca.call_status === "initiated" ||
                  ca.call_status === "ringing" ||
                  ca.call_status === "answered") &&
                ca.ended_at === null,
            );
            if (hasOpenAttempt) {
              n.outcome_uncertain = true;
              n.dispatch_claim_token = null;
              n.dispatch_claim_expires_at = null;
            }
          }
        }

        const claimed = [];
        for (const n of notifications) {
          if (
            n.accident_id === accidentId &&
            ids.includes(n.id) &&
            !n.outcome_uncertain
          ) {
            const hasOpenAttempt = callAttempts.some(
              (ca) =>
                ca.notification_id === n.id &&
                (ca.call_status === "initiated" ||
                  ca.call_status === "ringing" ||
                  ca.call_status === "answered") &&
                ca.ended_at === null,
            );
            const eligible = !hasOpenAttempt &&
              (n.status === "pending" ||
                n.status === "queued" ||
                (n.status === "attempting" &&
                  n.dispatch_claim_expires_at !== null &&
                  n.dispatch_claim_expires_at <= nowMs));
            if (eligible) {
              n.status = "attempting";
              n.dispatch_claim_token = crypto.randomUUID();
              n.dispatch_claim_expires_at = nowMs + claimSec * 1000;
              claimed.push({
                notification_id: n.id,
                dispatch_claim_token: n.dispatch_claim_token,
              });
            }
          }
        }

        return {
          data: { accepted: true, notifications: claimed },
          error: null,
        };
      }

      case "begin_notification_provider_call": {
        const notifId = args.p_notification_id as string;
        const execToken = args.p_execution_token as string;
        const claimToken = args.p_dispatch_claim_token as string;

        const n = notifications.find((x) => x.id === notifId);
        if (!n) {
          return {
            data: {
              allowed: false,
              already_initiated: false,
              reason: "NOT_FOUND",
            },
            error: null,
          };
        }

        const exec = executions.find(
          (e) =>
            e.accident_id === n.accident_id &&
            e.execution_token === execToken &&
            e.status === "processing" &&
            e.lease_expires_at !== null &&
            e.lease_expires_at > nowMs,
        );
        if (!exec) {
          return {
            data: {
              allowed: false,
              already_initiated: false,
              reason: "EXECUTION_LEASE_LOST",
            },
            error: null,
          };
        }

        if (
          n.status !== "attempting" ||
          n.outcome_uncertain ||
          n.dispatch_claim_token !== claimToken ||
          n.dispatch_claim_expires_at === null ||
          n.dispatch_claim_expires_at <= nowMs
        ) {
          return {
            data: {
              allowed: false,
              already_initiated: false,
              reason: "NOTIFICATION_CLAIM_LOST",
            },
            error: null,
          };
        }

        const existingAttempt = callAttempts.find(
          (ca) =>
            ca.notification_id === n.id &&
            ca.dispatch_claim_token === claimToken,
        );
        if (existingAttempt) {
          return {
            data: {
              allowed: false,
              already_initiated: true,
              reconciliation_required: true,
              reason: "ALREADY_INITIATED",
              notification_id: n.id,
              call_attempt_id: existingAttempt.id,
              attempt_number: existingAttempt.attempt_number,
              provider_idempotency_key:
                existingAttempt.provider_idempotency_key,
            },
            error: null,
          };
        }

        n.attempts += 1;
        const attemptId = crypto.randomUUID();
        const providerIdemKey = `aers:${n.id}:attempt:${n.attempts}`;
        callAttempts.push({
          id: attemptId,
          notification_id: n.id,
          attempt_number: n.attempts,
          call_status: "initiated",
          ended_at: null,
          provider_call_id: null,
          provider_idempotency_key: providerIdemKey,
          dispatch_claim_token: claimToken,
        });

        return {
          data: {
            allowed: true,
            already_initiated: false,
            reconciliation_required: false,
            notification_id: n.id,
            call_attempt_id: attemptId,
            attempt_number: n.attempts,
            provider_idempotency_key: providerIdemKey,
          },
          error: null,
        };
      }

      case "record_notification_dispatch_result": {
        const notifId = args.p_notification_id as string;
        const execToken = args.p_execution_token as string;
        const claimToken = args.p_dispatch_claim_token as string;
        const outcome = args.p_outcome as string | null | undefined;
        const providerCallId = args.p_provider_call_id as string | null;

        if (
          outcome === null ||
          outcome === undefined ||
          (outcome !== "sent" &&
            outcome !== "failed_definite" &&
            outcome !== "uncertain_timeout")
        ) {
          return {
            data: null,
            error: { message: `Invalid dispatch outcome: ${outcome}` },
          };
        }

        const n = notifications.find((x) => x.id === notifId);
        if (!n) {
          return {
            data: { updated: false, reason: "LEASE_LOST" },
            error: null,
          };
        }

        const exec = executions.find(
          (e) =>
            e.accident_id === n.accident_id &&
            e.execution_token === execToken &&
            e.status === "processing" &&
            e.lease_expires_at !== null &&
            e.lease_expires_at > nowMs,
        );
        if (
          !exec ||
          n.status !== "attempting" ||
          n.dispatch_claim_token !== claimToken ||
          n.dispatch_claim_expires_at === null ||
          n.dispatch_claim_expires_at <= nowMs
        ) {
          return {
            data: { updated: false, reason: "LEASE_LOST" },
            error: null,
          };
        }

        const ca = callAttempts.find(
          (c) =>
            c.notification_id === n.id &&
            c.attempt_number === n.attempts &&
            c.dispatch_claim_token === claimToken,
        );
        if (!ca) {
          return {
            data: { updated: false, reason: "CALL_ATTEMPT_MISMATCH" },
            error: null,
          };
        }

        n.dispatch_claim_token = null;
        n.dispatch_claim_expires_at = null;

        if (outcome === "sent") {
          n.status = "sent";
          ca.provider_call_id = providerCallId;
        } else if (outcome === "failed_definite") {
          n.status = "failed";
          ca.call_status = "failed";
          ca.ended_at = nowMs;
        } else {
          n.status = "attempting";
          n.outcome_uncertain = true;
        }

        return {
          data: { updated: true, notification_id: n.id, outcome },
          error: null,
        };
      }

      case "complete_n8n_webhook_execution": {
        const idemKey = args.p_idempotency_key as string;
        const execToken = args.p_execution_token as string;
        const exec = executions.find(
          (e) =>
            e.idempotency_key === idemKey &&
            e.status === "processing" &&
            e.execution_token === execToken &&
            e.lease_expires_at !== null &&
            e.lease_expires_at > nowMs,
        );
        if (!exec) {
          return {
            data: { updated: false, reason: "LEASE_LOST" },
            error: null,
          };
        }

        const hasRemaining = notifications.some(
          (n) =>
            n.accident_id === exec.accident_id &&
            (n.status === "pending" ||
              n.status === "queued" ||
              n.status === "attempting" ||
              n.outcome_uncertain),
        );
        if (hasRemaining) {
          return {
            data: { updated: false, reason: "NOTIFICATIONS_REMAINING" },
            error: null,
          };
        }

        exec.status = "completed";
        exec.execution_token = null;
        exec.lease_expires_at = null;
        return { data: { updated: true, status: "completed" }, error: null };
      }

      case "fail_n8n_webhook_execution": {
        const idemKey = args.p_idempotency_key as string;
        const execToken = args.p_execution_token as string;
        const exec = executions.find(
          (e) =>
            e.idempotency_key === idemKey &&
            e.status === "processing" &&
            e.execution_token === execToken &&
            e.lease_expires_at !== null &&
            e.lease_expires_at > nowMs,
        );
        if (!exec) {
          return {
            data: { updated: false, reason: "LEASE_LOST" },
            error: null,
          };
        }
        exec.status = "failed";
        exec.execution_token = null;
        exec.lease_expires_at = null;
        return { data: { updated: true, status: "failed" }, error: null };
      }

      case "find_nearest_hospitals_for_accident": {
        const accidentId = args.p_accident_id as string;
        const execToken = args.p_execution_token as string;
        const limit = (args.p_limit as number) ?? 3;
        const exec = executions.find(
          (e) =>
            e.accident_id === accidentId &&
            e.execution_token === execToken &&
            e.status === "processing" &&
            e.lease_expires_at !== null &&
            e.lease_expires_at > nowMs,
        );
        if (!exec) {
          return {
            data: { accepted: false, reason: "LEASE_LOST", hospitals: [] },
            error: null,
          };
        }
        return {
          data: {
            accepted: true,
            accident_id: accidentId,
            hospitals: SIM_HOSPITALS.slice(0, limit),
          },
          error: null,
        };
      }

      case "record_hospital_dispatch": {
        const accidentId = args.p_accident_id as string;
        const execToken = args.p_execution_token as string;
        const hospitalId = args.p_hospital_id as string;
        const hospitalName = args.p_hospital_name as string;
        const outcome = args.p_outcome as string;
        const failureReason = args.p_failure_reason as string | null;

        const exec = executions.find(
          (e) =>
            e.accident_id === accidentId &&
            e.execution_token === execToken &&
            e.status === "processing" &&
            e.lease_expires_at !== null &&
            e.lease_expires_at > nowMs,
        );
        if (!exec) {
          return {
            data: { updated: false, reason: "LEASE_LOST" },
            error: null,
          };
        }

        const alreadyAccepted = hospitalDispatches.find(
          (d) =>
            d.accident_id === accidentId &&
            (d.dispatch_status === "accepted" ||
              d.dispatch_status === "acknowledged"),
        );
        if (alreadyAccepted && alreadyAccepted.hospital_id !== hospitalId) {
          return {
            data: {
              updated: false,
              already_accepted: true,
              accepted_hospital_id: alreadyAccepted.hospital_id,
              accepted_hospital_name: alreadyAccepted.hospital_name,
              reason: "HOSPITAL_ALREADY_ACCEPTED",
            },
            error: null,
          };
        }

        const isAccepted = outcome === "accepted" || outcome === "acknowledged";
        const targetStatus = isAccepted
          ? (outcome as "accepted" | "acknowledged")
          : outcome === "rejected"
          ? "rejected"
          : "failed";

        const existing = hospitalDispatches.find(
          (d) => d.accident_id === accidentId && d.hospital_id === hospitalId,
        );
        if (existing) {
          existing.dispatch_status = targetStatus;
          existing.failure_reason = isAccepted ? null : failureReason;
        } else {
          hospitalDispatches.push({
            id: crypto.randomUUID(),
            accident_id: accidentId,
            hospital_id: hospitalId,
            hospital_name: hospitalName,
            dispatch_status: targetStatus,
            failure_reason: isAccepted ? null : failureReason,
          });
        }

        return {
          data: {
            updated: true,
            accident_id: accidentId,
            hospital_id: hospitalId,
            hospital_name: hospitalName,
            dispatch_status: targetStatus,
            accepted: isAccepted,
          },
          error: null,
        };
      }

      default:
        return { data: null, error: { message: "Unknown RPC" } };
    }
  };

  return {
    callRpc,
    advanceMs,
    notifications,
    callAttempts,
    executions,
    hospitalDispatches,
  };
}

const SECRET = "test-idempotency-secret";
const ACCIDENT_ID = "11111111-1111-1111-1111-111111111111";
const EVENT_ID = "22222222-2222-2222-2222-222222222222";
const N1 = "33333333-3333-3333-3333-333333333331";
const N2 = "33333333-3333-3333-3333-333333333332";
const N3 = "33333333-3333-3333-3333-333333333333";
const IDEM_KEY = `emergency:${ACCIDENT_ID}:voice_call:v1`;

async function post(
  handler: (req: Request) => Promise<Response>,
  body: Record<string, unknown>,
  secret = SECRET,
) {
  const res = await handler(
    new Request("https://local.test/functions/v1/n8n_idempotency", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-aers-idempotency-secret": secret,
      },
      body: JSON.stringify(body),
    }),
  );
  return { status: res.status, json: await res.json() };
}

Deno.test("rejects unauthenticated requests with 401", async () => {
  const sim = createSimulatedRpc([]);
  const handler = createIdempotencyHandler({
    expectedSecret: SECRET,
    callRpc: sim.callRpc,
  });
  const res = await post(handler, { action: "acquire" }, "wrong-secret");
  assert(res.status === 401, "expected 401");
});

Deno.test("concurrent duplicate acquire requests allow only one ACCEPT_NEW and return 409 for in-progress duplicates", async () => {
  const sim = createSimulatedRpc([]);
  const handler = createIdempotencyHandler({
    expectedSecret: SECRET,
    callRpc: sim.callRpc,
  });

  const responses = await Promise.all(
    Array.from({ length: 5 }, () =>
      post(handler, {
        action: "acquire",
        event_id: EVENT_ID,
        idempotency_key: IDEM_KEY,
        accident_id: ACCIDENT_ID,
      })),
  );

  const accepted = responses.filter((r) => r.json.decision === "ACCEPT_NEW");
  const inProgress = responses.filter(
    (r) => r.status === 409 && r.json.decision === "DUPLICATE_IN_PROGRESS",
  );

  assert(
    accepted.length === 1,
    `expected 1 ACCEPT_NEW, got ${accepted.length}`,
  );
  assert(
    inProgress.length === 4,
    `expected 4 409 DUPLICATE_IN_PROGRESS, got ${inProgress.length}`,
  );
});

Deno.test("duplicate webhook after completion returns 200 DUPLICATE_COMPLETED", async () => {
  const sim = createSimulatedRpc([]);
  const handler = createIdempotencyHandler({
    expectedSecret: SECRET,
    callRpc: sim.callRpc,
  });

  const acq = await post(handler, {
    action: "acquire",
    event_id: EVENT_ID,
    idempotency_key: IDEM_KEY,
    accident_id: ACCIDENT_ID,
  });
  assert(
    acq.status === 200 && acq.json.decision === "ACCEPT_NEW",
    "expected ACCEPT_NEW",
  );

  const comp = await post(handler, {
    action: "complete",
    idempotency_key: IDEM_KEY,
    execution_token: acq.json.execution_token,
  });
  assert(
    comp.status === 200 && comp.json.updated === true,
    "expected complete",
  );

  const dup = await post(handler, {
    action: "acquire",
    event_id: EVENT_ID,
    idempotency_key: IDEM_KEY,
    accident_id: ACCIDENT_ID,
  });
  assert(
    dup.status === 200 && dup.json.decision === "DUPLICATE_COMPLETED",
    "expected 200 DUPLICATE_COMPLETED",
  );
});

Deno.test("partial failure recovery: 2 of 3 sent, crash before 3rd, retry claims only 3rd", async () => {
  const sim = createSimulatedRpc([
    {
      id: N1,
      accident_id: ACCIDENT_ID,
      status: "queued",
      attempts: 0,
      dispatch_claim_token: null,
      dispatch_claim_expires_at: null,
      outcome_uncertain: false,
    },
    {
      id: N2,
      accident_id: ACCIDENT_ID,
      status: "queued",
      attempts: 0,
      dispatch_claim_token: null,
      dispatch_claim_expires_at: null,
      outcome_uncertain: false,
    },
    {
      id: N3,
      accident_id: ACCIDENT_ID,
      status: "queued",
      attempts: 0,
      dispatch_claim_token: null,
      dispatch_claim_expires_at: null,
      outcome_uncertain: false,
    },
  ]);
  const handler = createIdempotencyHandler({
    expectedSecret: SECRET,
    callRpc: sim.callRpc,
  });

  // Run 1
  const acq1 = await post(handler, {
    action: "acquire",
    event_id: EVENT_ID,
    idempotency_key: IDEM_KEY,
    accident_id: ACCIDENT_ID,
  });
  const token1 = acq1.json.execution_token;

  const claim1 = await post(handler, {
    action: "claim_notifications",
    accident_id: ACCIDENT_ID,
    notification_ids: [N1, N2, N3],
    execution_token: token1,
  });
  assert(claim1.json.notifications.length === 3, "expected all 3 claimed");

  // Dispatch N1 & N2 successfully, crash before begin_call on N3
  for (const item of claim1.json.notifications.slice(0, 2)) {
    const beg = await post(handler, {
      action: "begin_call",
      notification_id: item.notification_id,
      execution_token: token1,
      dispatch_claim_token: item.dispatch_claim_token,
    });
    assert(
      beg.status === 200 && beg.json.allowed === true,
      "expected begin_call allowed",
    );

    const rec = await post(handler, {
      action: "record_result",
      notification_id: item.notification_id,
      execution_token: token1,
      dispatch_claim_token: item.dispatch_claim_token,
      outcome: "sent",
      provider_call_id: `sim-call-${item.notification_id}`,
    });
    assert(
      rec.status === 200 && rec.json.updated === true,
      "expected sent recorded",
    );
  }

  // Lease expires (crash)
  sim.advanceMs(301_000);

  // Run 2
  const acq2 = await post(handler, {
    action: "acquire",
    event_id: EVENT_ID,
    idempotency_key: IDEM_KEY,
    accident_id: ACCIDENT_ID,
  });
  assert(acq2.json.decision === "ACCEPT_RETRY", "expected ACCEPT_RETRY");
  const token2 = acq2.json.execution_token;

  // Stale token1 is rejected
  const staleBegin = await post(handler, {
    action: "begin_call",
    notification_id: N3,
    execution_token: token1,
    dispatch_claim_token: claim1.json.notifications[2].dispatch_claim_token,
  });
  assert(
    staleBegin.status === 409 && staleBegin.json.allowed === false,
    "stale token must be rejected",
  );

  // Only N3 is claimed by Run 2
  const claim2 = await post(handler, {
    action: "claim_notifications",
    accident_id: ACCIDENT_ID,
    notification_ids: [N1, N2, N3],
    execution_token: token2,
  });
  assert(claim2.json.notifications.length === 1, "expected only N3 claimed");
  assert(claim2.json.notifications[0].notification_id === N3, "expected N3");
});

Deno.test("crash after begin_notification_provider_call and uncertain_timeout block blind redials", async () => {
  const sim = createSimulatedRpc([
    {
      id: N1,
      accident_id: ACCIDENT_ID,
      status: "queued",
      attempts: 0,
      dispatch_claim_token: null,
      dispatch_claim_expires_at: null,
      outcome_uncertain: false,
    },
    {
      id: N2,
      accident_id: ACCIDENT_ID,
      status: "queued",
      attempts: 0,
      dispatch_claim_token: null,
      dispatch_claim_expires_at: null,
      outcome_uncertain: false,
    },
  ]);
  const handler = createIdempotencyHandler({
    expectedSecret: SECRET,
    callRpc: sim.callRpc,
  });

  const acq1 = await post(handler, {
    action: "acquire",
    event_id: EVENT_ID,
    idempotency_key: IDEM_KEY,
    accident_id: ACCIDENT_ID,
  });
  const token1 = acq1.json.execution_token;

  const claim1 = await post(handler, {
    action: "claim_notifications",
    accident_id: ACCIDENT_ID,
    notification_ids: [N1, N2],
    execution_token: token1,
  });

  // N1: begin_call succeeds, then crashes before record_result
  await post(handler, {
    action: "begin_call",
    notification_id: N1,
    execution_token: token1,
    dispatch_claim_token: claim1.json.notifications[0].dispatch_claim_token,
  });

  // N2: begin_call succeeds, provider times out -> uncertain_timeout
  await post(handler, {
    action: "begin_call",
    notification_id: N2,
    execution_token: token1,
    dispatch_claim_token: claim1.json.notifications[1].dispatch_claim_token,
  });
  const rec2 = await post(handler, {
    action: "record_result",
    notification_id: N2,
    execution_token: token1,
    dispatch_claim_token: claim1.json.notifications[1].dispatch_claim_token,
    outcome: "uncertain_timeout",
    error:
      "Provider timed out at https://api.twilio.test/calls?token=secret123",
  });
  assert(
    rec2.status === 200 && rec2.json.outcome === "uncertain_timeout",
    "expected uncertain_timeout",
  );

  // Lease expires and retry runs
  sim.advanceMs(301_000);
  const acq2 = await post(handler, {
    action: "acquire",
    event_id: EVENT_ID,
    idempotency_key: IDEM_KEY,
    accident_id: ACCIDENT_ID,
  });
  const claim2 = await post(handler, {
    action: "claim_notifications",
    accident_id: ACCIDENT_ID,
    notification_ids: [N1, N2],
    execution_token: acq2.json.execution_token,
  });

  assert(
    claim2.json.notifications.length === 0,
    "neither N1 nor N2 should be blindly redialed",
  );
  assert(
    sim.notifications[0].outcome_uncertain === true,
    "N1 must be marked outcome_uncertain",
  );
  assert(
    sim.notifications[1].outcome_uncertain === true,
    "N2 must be marked outcome_uncertain",
  );
});

Deno.test("duplicate begin_call with same dispatch_claim_token is rejected as already_initiated and cannot reach provider branch", async () => {
  const sim = createSimulatedRpc([
    {
      id: N1,
      accident_id: ACCIDENT_ID,
      status: "queued",
      attempts: 0,
      dispatch_claim_token: null,
      dispatch_claim_expires_at: null,
      outcome_uncertain: false,
    },
  ]);
  const handler = createIdempotencyHandler({
    expectedSecret: SECRET,
    callRpc: sim.callRpc,
  });

  const acq = await post(handler, {
    action: "acquire",
    event_id: EVENT_ID,
    idempotency_key: IDEM_KEY,
    accident_id: ACCIDENT_ID,
  });
  const claim = await post(handler, {
    action: "claim_notifications",
    accident_id: ACCIDENT_ID,
    notification_ids: [N1],
    execution_token: acq.json.execution_token,
  });
  const claimToken = claim.json.notifications[0].dispatch_claim_token;

  let simulatedProviderCalls = 0;
  const shouldEnterProviderBranch = (
    res: { status: number; json: Record<string, unknown> },
  ) =>
    res.status === 200 && res.json.allowed === true &&
    res.json.already_initiated === false;

  const first = await post(handler, {
    action: "begin_call",
    notification_id: N1,
    execution_token: acq.json.execution_token,
    dispatch_claim_token: claimToken,
  });
  assert(
    shouldEnterProviderBranch(first),
    "first begin_call should enter provider branch",
  );
  if (shouldEnterProviderBranch(first)) simulatedProviderCalls += 1;

  const second = await post(handler, {
    action: "begin_call",
    notification_id: N1,
    execution_token: acq.json.execution_token,
    dispatch_claim_token: claimToken,
  });
  assert(second.status === 409, "second begin_call must return 409");
  assert(
    second.json.allowed === false,
    "second begin_call must have allowed=false",
  );
  assert(
    second.json.already_initiated === true,
    "second begin_call must have already_initiated=true",
  );
  assert(
    second.json.reconciliation_required === true,
    "second begin_call must require reconciliation",
  );
  assert(
    !shouldEnterProviderBranch(second),
    "second begin_call must never reach provider branch",
  );
  if (shouldEnterProviderBranch(second)) simulatedProviderCalls += 1;

  assert(
    simulatedProviderCalls === 1,
    "provider branch must be entered only once",
  );
  assert(sim.notifications[0].attempts === 1, "attempts must remain 1");
  assert(sim.callAttempts.length === 1, "must only create 1 call_attempts row");
});

Deno.test("expired execution attempting record_result is rejected with 409 LEASE_LOST", async () => {
  const sim = createSimulatedRpc([
    {
      id: N1,
      accident_id: ACCIDENT_ID,
      status: "queued",
      attempts: 0,
      dispatch_claim_token: null,
      dispatch_claim_expires_at: null,
      outcome_uncertain: false,
    },
  ]);
  const handler = createIdempotencyHandler({
    expectedSecret: SECRET,
    callRpc: sim.callRpc,
  });

  const acq = await post(handler, {
    action: "acquire",
    event_id: EVENT_ID,
    idempotency_key: IDEM_KEY,
    accident_id: ACCIDENT_ID,
    lease_seconds: 60,
  });
  const claim = await post(handler, {
    action: "claim_notifications",
    accident_id: ACCIDENT_ID,
    notification_ids: [N1],
    execution_token: acq.json.execution_token,
  });
  const claimToken = claim.json.notifications[0].dispatch_claim_token;

  await post(handler, {
    action: "begin_call",
    notification_id: N1,
    execution_token: acq.json.execution_token,
    dispatch_claim_token: claimToken,
  });

  // Execution lease expires
  sim.advanceMs(61_000);

  const rec = await post(handler, {
    action: "record_result",
    notification_id: N1,
    execution_token: acq.json.execution_token,
    dispatch_claim_token: claimToken,
    outcome: "sent",
    provider_call_id: "sim-late-call",
  });
  assert(
    rec.status === 409 && rec.json.updated === false &&
      rec.json.reason === "LEASE_LOST",
    "expired execution must be rejected",
  );
});

Deno.test("rejects same event_id with different idempotency_key and same idempotency_key with different event_id", async () => {
  const sim = createSimulatedRpc([]);
  const handler = createIdempotencyHandler({
    expectedSecret: SECRET,
    callRpc: sim.callRpc,
  });

  const first = await post(handler, {
    action: "acquire",
    event_id: EVENT_ID,
    idempotency_key: IDEM_KEY,
    accident_id: ACCIDENT_ID,
  });
  assert(
    first.status === 200 && first.json.decision === "ACCEPT_NEW",
    "first acquire should succeed",
  );

  const diffKey = await post(handler, {
    action: "acquire",
    event_id: EVENT_ID,
    idempotency_key: "emergency:other:voice_call:v1",
    accident_id: ACCIDENT_ID,
  });
  assert(
    diffKey.status === 409 && diffKey.json.decision === "CONFLICT",
    "same event_id with different idempotency_key must return 409 CONFLICT",
  );

  const diffEvent = await post(handler, {
    action: "acquire",
    event_id: "44444444-4444-4444-4444-444444444444",
    idempotency_key: IDEM_KEY,
    accident_id: ACCIDENT_ID,
  });
  assert(
    diffEvent.status === 409 && diffEvent.json.decision === "CONFLICT",
    "same idempotency_key with different event_id must return 409 CONFLICT",
  );
});

Deno.test("existing open call_attempt prevents notification reclaim even if notification status is queued", async () => {
  const sim = createSimulatedRpc([
    {
      id: N1,
      accident_id: ACCIDENT_ID,
      status: "queued",
      attempts: 1,
      dispatch_claim_token: null,
      dispatch_claim_expires_at: null,
      outcome_uncertain: false,
    },
  ]);
  sim.callAttempts.push({
    id: "55555555-5555-5555-5555-555555555555",
    notification_id: N1,
    attempt_number: 1,
    call_status: "initiated",
    ended_at: null,
    provider_call_id: null,
    provider_idempotency_key: `aers:${N1}:attempt:1`,
    dispatch_claim_token: "66666666-6666-6666-6666-666666666666",
  });

  const handler = createIdempotencyHandler({
    expectedSecret: SECRET,
    callRpc: sim.callRpc,
  });
  const acq = await post(handler, {
    action: "acquire",
    event_id: EVENT_ID,
    idempotency_key: IDEM_KEY,
    accident_id: ACCIDENT_ID,
  });
  const claim = await post(handler, {
    action: "claim_notifications",
    accident_id: ACCIDENT_ID,
    notification_ids: [N1],
    execution_token: acq.json.execution_token,
  });
  assert(
    claim.status === 200 && claim.json.notifications.length === 0,
    "notification with open call_attempt must not be claimed",
  );
});

Deno.test("ringing and answered open call_attempts prevent notification reclaim", async () => {
  const sim = createSimulatedRpc([
    {
      id: N1,
      accident_id: ACCIDENT_ID,
      status: "queued",
      attempts: 1,
      dispatch_claim_token: null,
      dispatch_claim_expires_at: null,
      outcome_uncertain: false,
    },
    {
      id: N2,
      accident_id: ACCIDENT_ID,
      status: "queued",
      attempts: 1,
      dispatch_claim_token: null,
      dispatch_claim_expires_at: null,
      outcome_uncertain: false,
    },
  ]);
  sim.callAttempts.push(
    {
      id: "55555555-5555-5555-5555-555555555551",
      notification_id: N1,
      attempt_number: 1,
      call_status: "ringing",
      ended_at: null,
      provider_call_id: "call-1",
      provider_idempotency_key: `aers:${N1}:attempt:1`,
      dispatch_claim_token: "66666666-6666-6666-6666-666666666661",
    },
    {
      id: "55555555-5555-5555-5555-555555555552",
      notification_id: N2,
      attempt_number: 1,
      call_status: "answered",
      ended_at: null,
      provider_call_id: "call-2",
      provider_idempotency_key: `aers:${N2}:attempt:1`,
      dispatch_claim_token: "66666666-6666-6666-6666-666666666662",
    },
  );

  const handler = createIdempotencyHandler({
    expectedSecret: SECRET,
    callRpc: sim.callRpc,
  });
  const acq = await post(handler, {
    action: "acquire",
    event_id: EVENT_ID,
    idempotency_key: IDEM_KEY,
    accident_id: ACCIDENT_ID,
  });
  const claim = await post(handler, {
    action: "claim_notifications",
    accident_id: ACCIDENT_ID,
    notification_ids: [N1, N2],
    execution_token: acq.json.execution_token,
  });
  assert(
    claim.status === 200 && claim.json.notifications.length === 0,
    "ringing/answered open call_attempts must block reclaim",
  );
});

Deno.test("expired execution lease rejects complete and fail", async () => {
  const sim = createSimulatedRpc([]);
  const handler = createIdempotencyHandler({
    expectedSecret: SECRET,
    callRpc: sim.callRpc,
  });

  const acq = await post(handler, {
    action: "acquire",
    event_id: EVENT_ID,
    idempotency_key: IDEM_KEY,
    accident_id: ACCIDENT_ID,
    lease_seconds: 60,
  });

  sim.advanceMs(61_000);

  const comp = await post(handler, {
    action: "complete",
    idempotency_key: IDEM_KEY,
    execution_token: acq.json.execution_token,
  });
  assert(
    comp.status === 409 && comp.json.updated === false &&
      comp.json.reason === "LEASE_LOST",
    "expired lease must reject complete",
  );

  const fail = await post(handler, {
    action: "fail",
    idempotency_key: IDEM_KEY,
    execution_token: acq.json.execution_token,
    error: "late failure",
  });
  assert(
    fail.status === 409 && fail.json.updated === false &&
      fail.json.reason === "LEASE_LOST",
    "expired lease must reject fail",
  );
});

Deno.test("rejects when event_id and idempotency_key match two different existing rows", async () => {
  const sim = createSimulatedRpc([]);
  const handler = createIdempotencyHandler({
    expectedSecret: SECRET,
    callRpc: sim.callRpc,
  });

  const eventA = "77777777-7777-7777-7777-777777777771";
  const keyA = "emergency:accA:voice_call:v1";
  const eventB = "77777777-7777-7777-7777-777777777772";
  const keyB = "emergency:accB:voice_call:v1";

  await post(handler, {
    action: "acquire",
    event_id: eventA,
    idempotency_key: keyA,
    accident_id: ACCIDENT_ID,
  });
  await post(handler, {
    action: "acquire",
    event_id: eventB,
    idempotency_key: keyB,
    accident_id: ACCIDENT_ID,
  });

  const cross = await post(handler, {
    action: "acquire",
    event_id: eventA,
    idempotency_key: keyB,
    accident_id: ACCIDENT_ID,
  });
  assert(
    cross.status === 409 && cross.json.decision === "CONFLICT",
    "cross-row conflict must return 409 CONFLICT",
  );
});

Deno.test("rejects malformed RPC responses and prevents RPC data from overriding success", async () => {
  const handlerUnknownDecision = createIdempotencyHandler({
    expectedSecret: SECRET,
    callRpc: () =>
      Promise.resolve({
        data: { decision: "WEIRD_UNKNOWN", success: true },
        error: null,
      }),
  });
  const res1 = await post(handlerUnknownDecision, {
    action: "acquire",
    event_id: EVENT_ID,
    idempotency_key: IDEM_KEY,
    accident_id: ACCIDENT_ID,
  });
  assert(
    res1.status === 502 && res1.json.success === false,
    "unknown acquire decision must return 502 with success=false",
  );

  const handlerNonObject = createIdempotencyHandler({
    expectedSecret: SECRET,
    callRpc: () => Promise.resolve({ data: "not-an-object", error: null }),
  });
  const res2 = await post(handlerNonObject, {
    action: "begin_call",
    notification_id: N1,
    execution_token: EVENT_ID,
    dispatch_claim_token: N2,
  });
  assert(
    res2.status === 502 && res2.json.success === false,
    "non-object RPC response must return 502",
  );

  const handlerSuccessOverride = createIdempotencyHandler({
    expectedSecret: SECRET,
    callRpc: () =>
      Promise.resolve({
        data: { updated: false, reason: "LEASE_LOST", success: true },
        error: null,
      }),
  });
  const res3 = await post(handlerSuccessOverride, {
    action: "complete",
    idempotency_key: IDEM_KEY,
    execution_token: EVENT_ID,
  });
  assert(
    res3.status === 409 && res3.json.success === false,
    "RPC payload must not override handler success=false",
  );
});

Deno.test("rejects oversized request bodies and oversized string inputs", async () => {
  const sim = createSimulatedRpc([]);
  const handler = createIdempotencyHandler({
    expectedSecret: SECRET,
    callRpc: sim.callRpc,
  });

  const oversizedBody = JSON.stringify({
    action: "acquire",
    event_id: EVENT_ID,
    idempotency_key: IDEM_KEY,
    accident_id: ACCIDENT_ID,
    padding: "x".repeat(70 * 1024),
  });
  const resBig = await handler(
    new Request("https://local.test/functions/v1/n8n_idempotency", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-aers-idempotency-secret": SECRET,
      },
      body: oversizedBody,
    }),
  );
  assert(resBig.status === 413, "oversized body must return 413");

  const resKey = await post(handler, {
    action: "acquire",
    event_id: EVENT_ID,
    idempotency_key: "k".repeat(201),
    accident_id: ACCIDENT_ID,
  });
  assert(resKey.status === 400, "oversized idempotency_key must return 400");

  const resProvider = await post(handler, {
    action: "begin_call",
    notification_id: N1,
    execution_token: EVENT_ID,
    dispatch_claim_token: N2,
    provider_name: "p".repeat(65),
  });
  assert(resProvider.status === 400, "oversized provider_name must return 400");

  const resCallId = await post(handler, {
    action: "record_result",
    notification_id: N1,
    execution_token: EVENT_ID,
    dispatch_claim_token: N2,
    outcome: "sent",
    provider_call_id: "c".repeat(129),
  });
  assert(
    resCallId.status === 400,
    "oversized provider_call_id must return 400",
  );
});

Deno.test("record_result rejects expired notification claim even if execution lease is still active", async () => {
  const sim = createSimulatedRpc([
    {
      id: N1,
      accident_id: ACCIDENT_ID,
      status: "queued",
      attempts: 0,
      dispatch_claim_token: null,
      dispatch_claim_expires_at: null,
      outcome_uncertain: false,
    },
  ]);
  const handler = createIdempotencyHandler({
    expectedSecret: SECRET,
    callRpc: sim.callRpc,
  });

  const acq = await post(handler, {
    action: "acquire",
    event_id: EVENT_ID,
    idempotency_key: IDEM_KEY,
    accident_id: ACCIDENT_ID,
    lease_seconds: 600,
  });
  const claim = await post(handler, {
    action: "claim_notifications",
    accident_id: ACCIDENT_ID,
    notification_ids: [N1],
    execution_token: acq.json.execution_token,
    claim_seconds: 30,
  });
  const claimToken = claim.json.notifications[0].dispatch_claim_token;

  await post(handler, {
    action: "begin_call",
    notification_id: N1,
    execution_token: acq.json.execution_token,
    dispatch_claim_token: claimToken,
  });

  // Notification claim (30s) expires while execution lease (600s) is still active
  sim.advanceMs(31_000);

  const rec = await post(handler, {
    action: "record_result",
    notification_id: N1,
    execution_token: acq.json.execution_token,
    dispatch_claim_token: claimToken,
    outcome: "sent",
    provider_call_id: "sim-call",
  });
  assert(
    rec.status === 409 && rec.json.updated === false &&
      rec.json.reason === "LEASE_LOST",
    "expired notification claim must be rejected",
  );
});

Deno.test("record_result rejects missing call_attempts row or mismatched dispatch_claim_token without altering notification", async () => {
  const sim = createSimulatedRpc([
    {
      id: N1,
      accident_id: ACCIDENT_ID,
      status: "queued",
      attempts: 0,
      dispatch_claim_token: null,
      dispatch_claim_expires_at: null,
      outcome_uncertain: false,
    },
  ]);
  const handler = createIdempotencyHandler({
    expectedSecret: SECRET,
    callRpc: sim.callRpc,
  });

  const acq = await post(handler, {
    action: "acquire",
    event_id: EVENT_ID,
    idempotency_key: IDEM_KEY,
    accident_id: ACCIDENT_ID,
  });
  const claim = await post(handler, {
    action: "claim_notifications",
    accident_id: ACCIDENT_ID,
    notification_ids: [N1],
    execution_token: acq.json.execution_token,
  });
  const claimToken = claim.json.notifications[0].dispatch_claim_token;

  // Missing call_attempts row (begin_call was never called)
  const missingAttempt = await post(handler, {
    action: "record_result",
    notification_id: N1,
    execution_token: acq.json.execution_token,
    dispatch_claim_token: claimToken,
    outcome: "sent",
    provider_call_id: "sim-call",
  });
  assert(
    missingAttempt.status === 409 &&
      missingAttempt.json.reason === "CALL_ATTEMPT_MISMATCH",
    "missing call_attempt must be rejected",
  );
  assert(
    sim.notifications[0].status === "attempting",
    "notification status must remain unchanged",
  );

  // Now create call_attempt, then corrupt its dispatch_claim_token to simulate mismatch
  await post(handler, {
    action: "begin_call",
    notification_id: N1,
    execution_token: acq.json.execution_token,
    dispatch_claim_token: claimToken,
  });
  sim.callAttempts[0].dispatch_claim_token =
    "99999999-9999-9999-9999-999999999999";

  const mismatched = await post(handler, {
    action: "record_result",
    notification_id: N1,
    execution_token: acq.json.execution_token,
    dispatch_claim_token: claimToken,
    outcome: "sent",
    provider_call_id: "sim-call",
  });
  assert(
    mismatched.status === 409 &&
      mismatched.json.reason === "CALL_ATTEMPT_MISMATCH",
    "mismatched call_attempt claim token must be rejected",
  );
  assert(
    sim.notifications[0].status === "attempting",
    "notification status must remain unchanged on mismatch",
  );
});

Deno.test("SQL migration explicitly rejects NULL p_outcome in record_notification_dispatch_result", async () => {
  const sqlUrl = new URL(
    "../../migrations/20261230060000_create_n8n_idempotency_and_notification_claims.sql",
    import.meta.url,
  );
  const sql = await Deno.readTextFile(sqlUrl);
  assert(
    sql.includes("IF p_outcome IS NULL") &&
      sql.includes(
        "OR p_outcome NOT IN ('sent', 'failed_definite', 'uncertain_timeout')",
      ),
    "record_notification_dispatch_result must explicitly reject NULL p_outcome",
  );
});

Deno.test("rejects malformed begin_call responses including missing already_initiated or allowed+already_initiated conflict", async () => {
  const handlerMissingFlag = createIdempotencyHandler({
    expectedSecret: SECRET,
    callRpc: () =>
      Promise.resolve({
        data: { allowed: true },
        error: null,
      }),
  });
  const res1 = await post(handlerMissingFlag, {
    action: "begin_call",
    notification_id: N1,
    execution_token: EVENT_ID,
    dispatch_claim_token: N2,
  });
  assert(
    res1.status === 502 && res1.json.success === false,
    "missing already_initiated must return 502",
  );

  const handlerContradictory = createIdempotencyHandler({
    expectedSecret: SECRET,
    callRpc: () =>
      Promise.resolve({
        data: { allowed: true, already_initiated: true },
        error: null,
      }),
  });
  const res2 = await post(handlerContradictory, {
    action: "begin_call",
    notification_id: N1,
    execution_token: EVENT_ID,
    dispatch_claim_token: N2,
  });
  assert(
    res2.status === 502 && res2.json.success === false,
    "allowed=true with already_initiated=true must return 502",
  );
});

Deno.test("enforces provider_call_id for real providers when outcome is sent, while allowing simulated provider without it", async () => {
  const sim = createSimulatedRpc([
    {
      id: N1,
      accident_id: ACCIDENT_ID,
      status: "queued",
      attempts: 0,
      dispatch_claim_token: null,
      dispatch_claim_expires_at: null,
      outcome_uncertain: false,
    },
  ]);
  const handler = createIdempotencyHandler({
    expectedSecret: SECRET,
    callRpc: sim.callRpc,
  });

  const acq = await post(handler, {
    action: "acquire",
    event_id: EVENT_ID,
    idempotency_key: IDEM_KEY,
    accident_id: ACCIDENT_ID,
  });
  const claim = await post(handler, {
    action: "claim_notifications",
    accident_id: ACCIDENT_ID,
    notification_ids: [N1],
    execution_token: acq.json.execution_token,
  });
  const claimToken = claim.json.notifications[0].dispatch_claim_token;

  await post(handler, {
    action: "begin_call",
    notification_id: N1,
    execution_token: acq.json.execution_token,
    dispatch_claim_token: claimToken,
  });

  // Real provider without provider_call_id -> 400
  const realMissing = await post(handler, {
    action: "record_result",
    notification_id: N1,
    execution_token: acq.json.execution_token,
    dispatch_claim_token: claimToken,
    outcome: "sent",
    provider_name: "twilio",
  });
  assert(
    realMissing.status === 400,
    "real provider sent without provider_call_id must return 400",
  );

  // Simulated provider without provider_call_id -> 200
  const simOk = await post(handler, {
    action: "record_result",
    notification_id: N1,
    execution_token: acq.json.execution_token,
    dispatch_claim_token: claimToken,
    outcome: "sent",
    provider_name: "simulated",
  });
  assert(
    simOk.status === 200 && simOk.json.updated === true,
    "simulated provider sent without provider_call_id should succeed",
  );
});

Deno.test("complete is rejected with 409 NOTIFICATIONS_REMAINING when notifications are pending, queued, attempting, or outcome_uncertain", async () => {
  for (
    const state of [
      { status: "pending" as const, outcome_uncertain: false },
      { status: "queued" as const, outcome_uncertain: false },
      { status: "attempting" as const, outcome_uncertain: false },
      { status: "attempting" as const, outcome_uncertain: true },
    ]
  ) {
    const sim = createSimulatedRpc([
      {
        id: N1,
        accident_id: ACCIDENT_ID,
        status: state.status,
        attempts: 0,
        dispatch_claim_token: null,
        dispatch_claim_expires_at: null,
        outcome_uncertain: state.outcome_uncertain,
      },
    ]);
    const handler = createIdempotencyHandler({
      expectedSecret: SECRET,
      callRpc: sim.callRpc,
    });

    const acq = await post(handler, {
      action: "acquire",
      event_id: EVENT_ID,
      idempotency_key: IDEM_KEY,
      accident_id: ACCIDENT_ID,
    });

    const comp = await post(handler, {
      action: "complete",
      idempotency_key: IDEM_KEY,
      execution_token: acq.json.execution_token,
    });
    assert(
      comp.status === 409 &&
        comp.json.success === false &&
        comp.json.updated === false &&
        comp.json.reason === "NOTIFICATIONS_REMAINING",
      `complete must return 409 NOTIFICATIONS_REMAINING for status=${state.status} uncertain=${state.outcome_uncertain}`,
    );
    assert(
      sim.executions[0].status === "processing",
      "execution must remain processing",
    );
  }
});

Deno.test("retry after fail_n8n_webhook_execution skips notifications with active claim or unresolved provider attempt", async () => {
  const sim = createSimulatedRpc([
    {
      id: N1,
      accident_id: ACCIDENT_ID,
      status: "queued",
      attempts: 0,
      dispatch_claim_token: null,
      dispatch_claim_expires_at: null,
      outcome_uncertain: false,
    },
    {
      id: N2,
      accident_id: ACCIDENT_ID,
      status: "queued",
      attempts: 0,
      dispatch_claim_token: null,
      dispatch_claim_expires_at: null,
      outcome_uncertain: false,
    },
    {
      id: N3,
      accident_id: ACCIDENT_ID,
      status: "queued",
      attempts: 0,
      dispatch_claim_token: null,
      dispatch_claim_expires_at: null,
      outcome_uncertain: false,
    },
  ]);
  const handler = createIdempotencyHandler({
    expectedSecret: SECRET,
    callRpc: sim.callRpc,
  });

  // Run 1 claims N1 and N2 (120s claim), begins call on N1 (unresolved), leaves N2 attempting (active claim), N3 untouched
  const acq1 = await post(handler, {
    action: "acquire",
    event_id: EVENT_ID,
    idempotency_key: IDEM_KEY,
    accident_id: ACCIDENT_ID,
  });
  const claim1 = await post(handler, {
    action: "claim_notifications",
    accident_id: ACCIDENT_ID,
    notification_ids: [N1, N2],
    execution_token: acq1.json.execution_token,
    claim_seconds: 120,
  });
  await post(handler, {
    action: "begin_call",
    notification_id: N1,
    execution_token: acq1.json.execution_token,
    dispatch_claim_token: claim1.json.notifications[0].dispatch_claim_token,
  });

  // Run 1 fails midway
  const fail1 = await post(handler, {
    action: "fail",
    idempotency_key: IDEM_KEY,
    execution_token: acq1.json.execution_token,
    error: "worker crashed",
  });
  assert(
    fail1.status === 200 && fail1.json.updated === true,
    "fail should succeed",
  );

  // Retry immediately while N1/N2 claims (120s) are still active -> only N3 is claimable
  const acq2 = await post(handler, {
    action: "acquire",
    event_id: EVENT_ID,
    idempotency_key: IDEM_KEY,
    accident_id: ACCIDENT_ID,
  });
  assert(acq2.json.decision === "ACCEPT_RETRY", "expected ACCEPT_RETRY");

  const claim2 = await post(handler, {
    action: "claim_notifications",
    accident_id: ACCIDENT_ID,
    notification_ids: [N1, N2, N3],
    execution_token: acq2.json.execution_token,
  });
  assert(
    claim2.json.notifications.length === 1,
    "only N3 should be claimed while N1/N2 claims are active",
  );
  assert(claim2.json.notifications[0].notification_id === N3, "expected N3");

  // Finish N3
  await post(handler, {
    action: "begin_call",
    notification_id: N3,
    execution_token: acq2.json.execution_token,
    dispatch_claim_token: claim2.json.notifications[0].dispatch_claim_token,
  });
  await post(handler, {
    action: "record_result",
    notification_id: N3,
    execution_token: acq2.json.execution_token,
    dispatch_claim_token: claim2.json.notifications[0].dispatch_claim_token,
    outcome: "sent",
    provider_call_id: "sim-n3",
  });

  // Completion is still blocked because N1 (unresolved attempt) and N2 (attempting) are not terminal
  const comp = await post(handler, {
    action: "complete",
    idempotency_key: IDEM_KEY,
    execution_token: acq2.json.execution_token,
  });
  assert(
    comp.status === 409 && comp.json.reason === "NOTIFICATIONS_REMAINING",
    "cannot complete while N1/N2 remain incomplete",
  );
});

Deno.test("SQL migration enforces canonical lock order (n8n_webhook_executions before emergency_notifications)", async () => {
  const sqlUrl = new URL(
    "../../migrations/20261230060000_create_n8n_idempotency_and_notification_claims.sql",
    import.meta.url,
  );
  const sql = await Deno.readTextFile(sqlUrl);

  for (
    const fnName of [
      "claim_eligible_notifications",
      "begin_notification_provider_call",
      "record_notification_dispatch_result",
      "complete_n8n_webhook_execution",
    ]
  ) {
    const start = sql.indexOf(`CREATE OR REPLACE FUNCTION public.${fnName}`);
    const end = sql.indexOf("$$;", start);
    assert(start !== -1 && end !== -1, `Could not locate ${fnName}`);
    const body = sql.slice(start, end);
    const execLockIdx = body.indexOf("FROM public.n8n_webhook_executions");
    const notifLockIdx = body.indexOf("FROM public.emergency_notifications");
    assert(
      execLockIdx !== -1 && notifLockIdx !== -1 && execLockIdx < notifLockIdx,
      `${fnName} must lock n8n_webhook_executions before emergency_notifications`,
    );
  }
});

Deno.test("SQL migration includes active_token index and ordered SKIP LOCKED expired cleanup", async () => {
  const sqlUrl = new URL(
    "../../migrations/20261230060000_create_n8n_idempotency_and_notification_claims.sql",
    import.meta.url,
  );
  const sql = await Deno.readTextFile(sqlUrl);

  assert(
    sql.includes("idx_n8n_webhook_executions_active_token") &&
      sql.includes("ON public.n8n_webhook_executions") &&
      sql.includes("(execution_token)"),
    "migration must include idx_n8n_webhook_executions_active_token",
  );

  const start = sql.indexOf(
    "CREATE OR REPLACE FUNCTION public.claim_eligible_notifications",
  );
  const end = sql.indexOf("$$;", start);
  const body = sql.slice(start, end);
  assert(
    body.includes("FOR UPDATE SKIP LOCKED") &&
      body.includes("v_expired_ids") &&
      body.includes("WHERE en.id = ANY(v_expired_ids)"),
    "claim_eligible_notifications must lock expired rows with SKIP LOCKED and re-verify in a separate statement",
  );
});

Deno.test("empty notification array is handled safely without errors", async () => {
  const sim = createSimulatedRpc([]);
  const handler = createIdempotencyHandler({
    expectedSecret: SECRET,
    callRpc: sim.callRpc,
  });

  const acq = await post(handler, {
    action: "acquire",
    event_id: EVENT_ID,
    idempotency_key: IDEM_KEY,
    accident_id: ACCIDENT_ID,
  });
  const claim = await post(handler, {
    action: "claim_notifications",
    accident_id: ACCIDENT_ID,
    notification_ids: [],
    execution_token: acq.json.execution_token,
  });
  assert(
    claim.status === 200 &&
      claim.json.accepted === true &&
      Array.isArray(claim.json.notifications) &&
      claim.json.notifications.length === 0,
    "empty notification_ids must return 200 with empty array",
  );
});

Deno.test("end-to-end hospital escalation: North NO_ANSWER, West ACCEPTED, East skipped", async () => {
  const sim = createSimulatedRpc([
    {
      id: N1,
      accident_id: ACCIDENT_ID,
      status: "queued",
      attempts: 0,
      dispatch_claim_token: null,
      dispatch_claim_expires_at: null,
      outcome_uncertain: false,
    },
  ]);
  const handler = createIdempotencyHandler({
    expectedSecret: SECRET,
    callRpc: sim.callRpc,
  });

  // 1. Acquire
  const acq = await post(handler, {
    action: "acquire",
    event_id: EVENT_ID,
    idempotency_key: IDEM_KEY,
    accident_id: ACCIDENT_ID,
  });
  const token = acq.json.execution_token;

  // 2. Claim & simulate contact notification
  const claim = await post(handler, {
    action: "claim_notifications",
    accident_id: ACCIDENT_ID,
    notification_ids: [N1],
    execution_token: token,
  });
  const cToken = claim.json.notifications[0].dispatch_claim_token;
  await post(handler, {
    action: "begin_call",
    notification_id: N1,
    execution_token: token,
    dispatch_claim_token: cToken,
  });
  await post(handler, {
    action: "record_result",
    notification_id: N1,
    execution_token: token,
    dispatch_claim_token: cToken,
    outcome: "sent",
    provider_name: "simulated",
  });

  // 3. Find nearest hospitals
  const hospRes = await post(handler, {
    action: "find_hospitals",
    accident_id: ACCIDENT_ID,
    execution_token: token,
    limit: 3,
  });
  assert(
    hospRes.status === 200 && hospRes.json.hospitals.length === 3,
    "expected 3 nearest hospitals",
  );

  // 4. Sequential escalation loop: North -> NO_ANSWER, West -> ACCEPTED, stop before East
  const processedHospitals: string[] = [];
  for (const h of hospRes.json.hospitals) {
    processedHospitals.push(h.hospital_name);
    const simOutcome = h.hospital_name.includes("North")
      ? "no_answer"
      : "accepted";
    const recHosp = await post(handler, {
      action: "record_hospital",
      accident_id: ACCIDENT_ID,
      execution_token: token,
      hospital_id: h.id,
      hospital_name: h.hospital_name,
      hospital_phone: h.emergency_phone,
      outcome: simOutcome,
    });
    assert(
      recHosp.status === 200 && recHosp.json.updated === true,
      "hospital record should succeed",
    );
    if (simOutcome === "accepted") {
      break; // Loop stops immediately on acceptance!
    }
  }

  assert(
    processedHospitals.length === 2 &&
      processedHospitals[0] === "North General Hospital" &&
      processedHospitals[1] === "West Trauma Center",
    "East Medical Institute must be skipped after West accepts",
  );

  // Verify database-level protection also blocks East if attempted after West accepted
  const lateEast = await post(handler, {
    action: "record_hospital",
    accident_id: ACCIDENT_ID,
    execution_token: token,
    hospital_id: SIM_HOSPITALS[2].id,
    hospital_name: SIM_HOSPITALS[2].hospital_name,
    outcome: "accepted",
  });
  assert(
    lateEast.status === 409 &&
      lateEast.json.reason === "HOSPITAL_ALREADY_ACCEPTED",
    "late hospital must be rejected with 409 HOSPITAL_ALREADY_ACCEPTED",
  );

  // 5. Complete execution
  const comp = await post(handler, {
    action: "complete",
    idempotency_key: IDEM_KEY,
    execution_token: token,
  });
  assert(
    comp.status === 200 && comp.json.updated === true,
    "execution should complete cleanly",
  );
});

Deno.test("all hospitals unavailable still records failures and completes execution", async () => {
  const sim = createSimulatedRpc([]);
  const handler = createIdempotencyHandler({
    expectedSecret: SECRET,
    callRpc: sim.callRpc,
  });

  const acq = await post(handler, {
    action: "acquire",
    event_id: EVENT_ID,
    idempotency_key: IDEM_KEY,
    accident_id: ACCIDENT_ID,
  });
  const token = acq.json.execution_token;

  const hospRes = await post(handler, {
    action: "find_hospitals",
    accident_id: ACCIDENT_ID,
    execution_token: token,
    limit: 3,
  });

  for (const h of hospRes.json.hospitals) {
    const rec = await post(handler, {
      action: "record_hospital",
      accident_id: ACCIDENT_ID,
      execution_token: token,
      hospital_id: h.id,
      hospital_name: h.hospital_name,
      outcome: "no_answer",
    });
    assert(
      rec.status === 200 && rec.json.dispatch_status === "failed",
      "expected failed dispatch status",
    );
  }

  assert(
    sim.hospitalDispatches.length === 3,
    "all 3 hospitals recorded as failed",
  );

  const comp = await post(handler, {
    action: "complete",
    idempotency_key: IDEM_KEY,
    execution_token: token,
  });
  assert(
    comp.status === 200 && comp.json.updated === true,
    "execution should complete even when all hospitals are unavailable",
  );
});
