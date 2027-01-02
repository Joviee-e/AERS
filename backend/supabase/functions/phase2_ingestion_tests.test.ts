import {
  createReportAccidentHandler,
  type ReportAccidentParams,
  sha256Hex,
} from "./report_accident/index.ts";

function assertEquals(actual: unknown, expected: unknown): void {
  if (actual !== expected) {
    throw new Error(
      `Assertion failed: expected ${JSON.stringify(expected)}, got ${
        JSON.stringify(actual)
      }`,
    );
  }
}

const RIDER_ID = "11111111-1111-4111-8111-111111111111";
const OTHER_RIDER_ID = "99999999-9999-4999-8999-999999999999";
const DEVICE_ID = "33333333-3333-4333-8333-333333333333";
const ACCIDENT_ID = "44444444-4444-4444-8444-444444444444";
const OUTBOX_ID = "55555555-5555-4555-8555-555555555555";
const FIXED_NOW = Date.parse("2027-01-02T12:00:00Z");

function okAuth(authHeader: string | null) {
  if (authHeader === "Bearer valid-jwt") {
    return Promise.resolve({ userId: RIDER_ID });
  }
  return Promise.resolve({ userId: null, error: "Invalid token" });
}

Deno.test("report_accident authenticates Flutter JWT, ignores spoofed rider_id, and returns 201", async () => {
  let capturedParams = null as ReportAccidentParams | null;
  const handler = createReportAccidentHandler({
    authenticateRider: okAuth,
    nowMs: () => FIXED_NOW,
    reportAccidentAtomic: (params) => {
      capturedParams = params;
      return Promise.resolve({
        data: {
          accepted: true,
          created: true,
          deduplicated: false,
          accident_id: ACCIDENT_ID,
          outbox_id: OUTBOX_ID,
          notifications_count: 2,
          status: "detected",
        },
        error: null,
      });
    },
  });

  const res = await handler(
    new Request("http://localhost/report_accident", {
      method: "POST",
      headers: { Authorization: "Bearer valid-jwt" },
      body: JSON.stringify({
        source: "flutter_sos",
        rider_id: OTHER_RIDER_ID,
        client_event_id: "sos-1",
        latitude: 20.025,
        longitude: 73.805,
        severity: "critical",
      }),
    }),
  );

  assertEquals(res.status, 201);
  assertEquals(capturedParams?.p_rider_id, RIDER_ID);
  assertEquals(capturedParams?.p_source, "flutter_sos");
  const json = await res.json();
  assertEquals(json.created, true);
  assertEquals(json.accident_id, ACCIDENT_ID);
});

Deno.test("report_accident hashes ESP32 device_key and blocks JWT fallback on esp32 source", async () => {
  let capturedHash: string | null = null;
  const deviceKey = "secret-esp32-key-0123456789abcdef";

  const handler = createReportAccidentHandler({
    authenticateRider: okAuth,
    nowMs: () => FIXED_NOW,
    reportAccidentAtomic: (params) => {
      capturedHash = params.p_device_key_hash;
      return Promise.resolve({
        data: {
          accepted: true,
          created: true,
          deduplicated: false,
          accident_id: ACCIDENT_ID,
          outbox_id: OUTBOX_ID,
          notifications_count: 1,
          status: "detected",
        },
        error: null,
      });
    },
  });

  const badRes = await handler(
    new Request("http://localhost/report_accident", {
      method: "POST",
      headers: { Authorization: "Bearer valid-jwt" },
      body: JSON.stringify({
        source: "esp32",
        device_id: DEVICE_ID,
        rider_id: RIDER_ID,
        device_key: deviceKey,
        latitude: 20.025,
        longitude: 73.805,
      }),
    }),
  );
  assertEquals(badRes.status, 400);

  const okRes = await handler(
    new Request("http://localhost/report_accident", {
      method: "POST",
      body: JSON.stringify({
        source: "esp32",
        device_id: DEVICE_ID,
        rider_id: RIDER_ID,
        device_key: deviceKey,
        latitude: 20.025,
        longitude: 73.805,
      }),
    }),
  );
  assertEquals(okRes.status, 201);
  assertEquals(capturedHash, await sha256Hex(deviceKey));
});

Deno.test("report_accident maps RPC rejection reasons to 401, 403, 422, 429 and replay to 200", async () => {
  const outcomes: Array<Record<string, unknown>> = [
    { accepted: false, reason: "INVALID_DEVICE_CREDENTIAL" },
    { accepted: false, reason: "ACCOUNT_INACTIVE" },
    { accepted: false, reason: "NO_EMERGENCY_CONTACTS" },
    { accepted: false, reason: "COOLDOWN_ACTIVE", retry_after_seconds: 12 },
    {
      accepted: true,
      created: false,
      deduplicated: true,
      reason: "IDEMPOTENT_REPLAY",
      accident_id: ACCIDENT_ID,
      outbox_id: OUTBOX_ID,
      status: "detected",
    },
  ];

  const handler = createReportAccidentHandler({
    authenticateRider: okAuth,
    nowMs: () => FIXED_NOW,
    reportAccidentAtomic: () =>
      Promise.resolve({ data: outcomes.shift() ?? null, error: null }),
  });

  const makeReq = () =>
    new Request("http://localhost/report_accident", {
      method: "POST",
      headers: { Authorization: "Bearer valid-jwt" },
      body: JSON.stringify({
        source: "flutter",
        latitude: 20.025,
        longitude: 73.805,
      }),
    });

  assertEquals((await handler(makeReq())).status, 401);
  assertEquals((await handler(makeReq())).status, 403);
  assertEquals((await handler(makeReq())).status, 422);
  assertEquals((await handler(makeReq())).status, 429);

  const replayRes = await handler(makeReq());
  assertEquals(replayRes.status, 200);
  const replayJson = await replayRes.json();
  assertEquals(replayJson.deduplicated, true);
  assertEquals(replayJson.reason, "IDEMPOTENT_REPLAY");
});

Deno.test("report_accident validates coordinates, timestamps, and body size", async () => {
  const handler = createReportAccidentHandler({
    authenticateRider: okAuth,
    nowMs: () => FIXED_NOW,
    reportAccidentAtomic: () => Promise.resolve({ data: null, error: null }),
  });

  const badLat = await handler(
    new Request("http://localhost/report_accident", {
      method: "POST",
      headers: { Authorization: "Bearer valid-jwt" },
      body: JSON.stringify({
        source: "flutter",
        latitude: 95,
        longitude: 73.8,
      }),
    }),
  );
  assertEquals(badLat.status, 400);

  const staleTs = await handler(
    new Request("http://localhost/report_accident", {
      method: "POST",
      headers: { Authorization: "Bearer valid-jwt" },
      body: JSON.stringify({
        source: "flutter",
        latitude: 20.0,
        longitude: 73.8,
        detected_at: "2027-01-02T11:00:00Z",
      }),
    }),
  );
  assertEquals(staleTs.status, 400);

  const hugeBody = await handler(
    new Request("http://localhost/report_accident", {
      method: "POST",
      headers: { Authorization: "Bearer valid-jwt" },
      body: JSON.stringify({
        source: "flutter",
        latitude: 20.0,
        longitude: 73.8,
        client_event_id: "x".repeat(20_000),
      }),
    }),
  );
  assertEquals(hugeBody.status, 413);
});

Deno.test("report_accident handles OPTIONS, 405, invalid JSON, location_accuracy, and ml_confidence", async () => {
  const handler = createReportAccidentHandler({
    authenticateRider: okAuth,
    nowMs: () => FIXED_NOW,
    reportAccidentAtomic: () => Promise.resolve({ data: null, error: null }),
  });

  const optRes = await handler(
    new Request("http://localhost/report_accident", { method: "OPTIONS" }),
  );
  assertEquals(optRes.status, 200);

  const getRes = await handler(
    new Request("http://localhost/report_accident", { method: "GET" }),
  );
  assertEquals(getRes.status, 405);

  const badJson = await handler(
    new Request("http://localhost/report_accident", {
      method: "POST",
      headers: { Authorization: "Bearer valid-jwt" },
      body: "{not-json",
    }),
  );
  assertEquals(badJson.status, 400);

  const badAcc = await handler(
    new Request("http://localhost/report_accident", {
      method: "POST",
      headers: { Authorization: "Bearer valid-jwt" },
      body: JSON.stringify({
        source: "flutter",
        latitude: 20.0,
        longitude: 73.8,
        location_accuracy: 9000,
      }),
    }),
  );
  assertEquals(badAcc.status, 400);

  const badConf = await handler(
    new Request("http://localhost/report_accident", {
      method: "POST",
      headers: { Authorization: "Bearer valid-jwt" },
      body: JSON.stringify({
        source: "flutter",
        latitude: 20.0,
        longitude: 73.8,
        ml_confidence: 1.5,
      }),
    }),
  );
  assertEquals(badConf.status, 400);
});
