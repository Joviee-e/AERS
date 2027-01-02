import { createProviderCallbackHandler } from "./provider_callback/index.ts";
import { createReconcileNotificationsHandler } from "./reconcile_notifications/index.ts";
import { createReportAccidentHandler } from "./report_accident/index.ts";

function assertEquals(actual: unknown, expected: unknown): void {
  if (actual !== expected) {
    throw new Error(
      `Assertion failed: expected ${JSON.stringify(expected)}, got ${
        JSON.stringify(actual)
      }`,
    );
  }
}

const SECRET = "test-callback-secret-123456";
const RECONCILE_SECRET = "test-reconcile-secret-654321";
const FIXED_NOW_MS = Date.parse("2027-01-02T13:45:00Z");
const TS_SEC = String(Math.floor(FIXED_NOW_MS / 1000));
const RIDER_ID = "11111111-1111-4111-8111-111111111111";
const NOTIF_ID = "22222222-2222-4222-8222-222222222222";
const ATTEMPT_ID = "33333333-3333-4333-8333-333333333333";

async function signCallback(
  secret: string,
  ts: string,
  eventId: string,
  rawBody: string,
): Promise<string> {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw",
    enc.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sig = await crypto.subtle.sign(
    "HMAC",
    key,
    enc.encode(`${ts}.${eventId}.${rawBody}`),
  );
  return "sha256=" +
    Array.from(new Uint8Array(sig), (b) => b.toString(16).padStart(2, "0"))
      .join("");
}

Deno.test("provider_callback verifies HMAC, timestamp window, and rejects invalid/acknowledged mismatches", async () => {
  const handler = createProviderCallbackHandler({
    expectedSecret: SECRET,
    nowMs: () => FIXED_NOW_MS,
    recordCallback: () =>
      Promise.resolve({
        data: {
          updated: true,
          deduplicated: false,
          notification_status: "delivered",
        },
        error: null,
      }),
  });

  const body = JSON.stringify({
    provider_name: "simulated",
    provider_call_id: "sim-call-1",
    call_status: "completed",
    acknowledged: false,
  });

  // Unauthenticated
  assertEquals(
    (await handler(
      new Request("http://localhost/provider_callback", {
        method: "POST",
        body,
      }),
    )).status,
    401,
  );

  // Stale timestamp (> 300s)
  const staleTs = String(Math.floor(FIXED_NOW_MS / 1000) - 400);
  const staleSig = await signCallback(SECRET, staleTs, "cb-evt-1", body);
  assertEquals(
    (await handler(
      new Request("http://localhost/provider_callback", {
        method: "POST",
        headers: {
          "X-AERS-Callback-Timestamp": staleTs,
          "X-AERS-Callback-Event-Id": "cb-evt-1",
          "X-AERS-Callback-Signature": staleSig,
        },
        body,
      }),
    )).status,
    401,
  );

  // Valid signature
  const validSig = await signCallback(SECRET, TS_SEC, "cb-evt-1", body);
  const okRes = await handler(
    new Request("http://localhost/provider_callback", {
      method: "POST",
      headers: {
        "X-AERS-Callback-Timestamp": TS_SEC,
        "X-AERS-Callback-Event-Id": "cb-evt-1",
        "X-AERS-Callback-Signature": validSig,
      },
      body,
    }),
  );
  assertEquals(okRes.status, 200);

  // Invalid acknowledged=true with failed status
  const badAckBody = JSON.stringify({
    provider_name: "simulated",
    provider_call_id: "sim-call-1",
    call_status: "failed",
    acknowledged: true,
  });
  const badAckSig = await signCallback(SECRET, TS_SEC, "cb-evt-2", badAckBody);
  assertEquals(
    (await handler(
      new Request("http://localhost/provider_callback", {
        method: "POST",
        headers: {
          "X-AERS-Callback-Timestamp": TS_SEC,
          "X-AERS-Callback-Event-Id": "cb-evt-2",
          "X-AERS-Callback-Signature": badAckSig,
        },
        body: badAckBody,
      }),
    )).status,
    400,
  );
});

Deno.test("reconcile_notifications enforces secret auth, exact attempt ID, and ignores spoofed reconciled_by", async () => {
  let capturedActor = "";
  const handler = createReconcileNotificationsHandler({
    expectedSecret: RECONCILE_SECRET,
    reconcileNotification: (p) => {
      capturedActor = p.p_reconciled_by;
      return Promise.resolve({
        data: {
          reconciled: true,
          notification_id: p.p_notification_id,
          status: p.p_resolved_status,
          reconciled_by: p.p_reconciled_by,
        },
        error: null,
      });
    },
  });

  // Missing secret -> 401
  assertEquals(
    (await handler(
      new Request("http://localhost/reconcile_notifications", {
        method: "POST",
        body: "{}",
      }),
    )).status,
    401,
  );

  // Missing exact attempt ID -> 400
  assertEquals(
    (await handler(
      new Request("http://localhost/reconcile_notifications", {
        method: "POST",
        headers: { "X-AERS-Reconcile-Secret": RECONCILE_SECRET },
        body: JSON.stringify({
          notification_id: NOTIF_ID,
          resolved_status: "failed",
          reconciliation_reason: "Verified provider timeout",
        }),
      }),
    )).status,
    400,
  );

  // Spoofed reconciled_by in body is ignored -> server identity used
  const okRes = await handler(
    new Request("http://localhost/reconcile_notifications", {
      method: "POST",
      headers: { "X-AERS-Reconcile-Secret": RECONCILE_SECRET },
      body: JSON.stringify({
        notification_id: NOTIF_ID,
        resolved_status: "acknowledged",
        reconciliation_reason: "Confirmed by provider status API",
        call_attempt_id: ATTEMPT_ID,
        reconciled_by: "spoofed-admin",
      }),
    }),
  );
  assertEquals(okRes.status, 200);
  assertEquals(capturedActor, "service:reconcile_notifications");
});

Deno.test("report_accident wakeup runs on created=true and still returns 201 if wakeup fails", async () => {
  let wakeupCalls = 0;
  const handler = createReportAccidentHandler({
    authenticateRider: () => Promise.resolve({ userId: RIDER_ID }),
    nowMs: () => FIXED_NOW_MS,
    reportAccidentAtomic: () =>
      Promise.resolve({
        data: {
          accepted: true,
          created: true,
          deduplicated: false,
          accident_id: "44444444-4444-4444-8444-444444444444",
          outbox_id: "55555555-5555-4555-8555-555555555555",
          notifications_count: 1,
          status: "detected",
        },
        error: null,
      }),
    wakeOutboxWorker: () => {
      wakeupCalls++;
      return Promise.reject(new Error("worker timeout"));
    },
  });

  const res = await handler(
    new Request("http://localhost/report_accident", {
      method: "POST",
      headers: { Authorization: "Bearer valid-jwt" },
      body: JSON.stringify({
        source: "flutter",
        latitude: 20.025,
        longitude: 73.805,
      }),
    }),
  );
  assertEquals(res.status, 201);
  assertEquals(wakeupCalls, 1);
});
