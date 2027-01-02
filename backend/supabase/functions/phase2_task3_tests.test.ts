import { createIncidentUpdatesHandler } from "./incident_updates/index.ts";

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
const ACCIDENT_ID = "22222222-2222-4222-8222-222222222222";
const EVIDENCE_ID = "33333333-3333-4333-8333-333333333333";
const FIXED_NOW = Date.parse("2027-01-02T13:30:00Z");

function okAuth(authHeader: string | null) {
  if (authHeader === "Bearer valid-jwt") {
    return Promise.resolve({ userId: RIDER_ID });
  }
  return Promise.resolve({ userId: null, error: "Invalid token" });
}

Deno.test("incident_updates enforces auth, CORS, 405, JSON validation, and body limit", async () => {
  const handler = createIncidentUpdatesHandler({
    authenticateRider: okAuth,
    nowMs: () => FIXED_NOW,
    recordLocation: () => Promise.resolve({ data: null, error: null }),
    registerEvidence: () => Promise.resolve({ data: null, error: null }),
    getIncidentStatus: () => Promise.resolve({ data: null, error: null }),
  });

  assertEquals(
    (await handler(
      new Request("http://localhost/incident_updates", { method: "OPTIONS" }),
    )).status,
    200,
  );
  assertEquals(
    (await handler(
      new Request("http://localhost/incident_updates", { method: "GET" }),
    )).status,
    405,
  );
  assertEquals(
    (await handler(
      new Request("http://localhost/incident_updates", {
        method: "POST",
        body: "{}",
      }),
    )).status,
    401,
  );
  assertEquals(
    (await handler(
      new Request("http://localhost/incident_updates", {
        method: "POST",
        headers: { Authorization: "Bearer valid-jwt" },
        body: "{bad",
      }),
    )).status,
    400,
  );
  assertEquals(
    (await handler(
      new Request("http://localhost/incident_updates", {
        method: "POST",
        headers: { Authorization: "Bearer valid-jwt" },
        body: JSON.stringify({ action: "get_status", pad: "x".repeat(20_000) }),
      }),
    )).status,
    413,
  );
});

Deno.test("incident_updates record_location validates inputs and maps 201, 403, 404, 409, 429", async () => {
  const responses: Array<Record<string, unknown>> = [
    { accepted: true, location_id: "loc-1" },
    { accepted: false, reason: "ACCOUNT_INACTIVE" },
    { accepted: false, reason: "ACCIDENT_INACTIVE_OR_NOT_FOUND" },
    { accepted: false, reason: "STALE_LOCATION_TIMESTAMP" },
    { accepted: false, reason: "RATE_LIMIT_EXCEEDED", retry_after_seconds: 2 },
    { accepted: false, reason: "LOCATION_CAP_REACHED" },
  ];
  let capturedRider = "";

  const handler = createIncidentUpdatesHandler({
    authenticateRider: okAuth,
    nowMs: () => FIXED_NOW,
    recordLocation: (p) => {
      capturedRider = p.p_rider_id;
      return Promise.resolve({ data: responses.shift() ?? null, error: null });
    },
    registerEvidence: () => Promise.resolve({ data: null, error: null }),
    getIncidentStatus: () => Promise.resolve({ data: null, error: null }),
  });

  const makeLocReq = (lat = 20.025) =>
    new Request("http://localhost/incident_updates", {
      method: "POST",
      headers: { Authorization: "Bearer valid-jwt" },
      body: JSON.stringify({
        action: "record_location",
        accident_id: ACCIDENT_ID,
        latitude: lat,
        longitude: 73.805,
        location_accuracy: 10,
      }),
    });

  assertEquals((await handler(makeLocReq(99))).status, 400);
  assertEquals((await handler(makeLocReq())).status, 201);
  assertEquals(capturedRider, RIDER_ID);
  assertEquals((await handler(makeLocReq())).status, 403);
  assertEquals((await handler(makeLocReq())).status, 404);
  assertEquals((await handler(makeLocReq())).status, 409);
  assertEquals((await handler(makeLocReq())).status, 429);
  assertEquals((await handler(makeLocReq())).status, 429);
});

Deno.test("incident_updates register_evidence maps 201, 200 replay, 409 conflict, 422 missing object, 503 unavailable", async () => {
  const responses: Array<Record<string, unknown>> = [
    {
      accepted: true,
      created: true,
      deduplicated: false,
      evidence_id: EVIDENCE_ID,
    },
    {
      accepted: true,
      created: false,
      deduplicated: true,
      reason: "IDEMPOTENT_REPLAY",
      evidence_id: EVIDENCE_ID,
    },
    { accepted: false, reason: "EVIDENCE_CONFLICT" },
    { accepted: false, reason: "EVIDENCE_OBJECT_NOT_FOUND" },
    { accepted: false, reason: "STORAGE_UNAVAILABLE" },
  ];

  const handler = createIncidentUpdatesHandler({
    authenticateRider: okAuth,
    nowMs: () => FIXED_NOW,
    recordLocation: () => Promise.resolve({ data: null, error: null }),
    registerEvidence: () =>
      Promise.resolve({ data: responses.shift() ?? null, error: null }),
    getIncidentStatus: () => Promise.resolve({ data: null, error: null }),
  });

  const makeEvReq = () =>
    new Request("http://localhost/incident_updates", {
      method: "POST",
      headers: { Authorization: "Bearer valid-jwt" },
      body: JSON.stringify({
        action: "register_evidence",
        accident_id: ACCIDENT_ID,
        evidence_id: EVIDENCE_ID,
        storage_path: `${RIDER_ID}/${ACCIDENT_ID}/${EVIDENCE_ID}.jpg`,
        media_type: "image/jpeg",
      }),
    });

  assertEquals((await handler(makeEvReq())).status, 201);
  assertEquals((await handler(makeEvReq())).status, 200);
  assertEquals((await handler(makeEvReq())).status, 409);
  assertEquals((await handler(makeEvReq())).status, 422);
  assertEquals((await handler(makeEvReq())).status, 503);
});

Deno.test("incident_updates get_status maps 200, 403, and 404", async () => {
  const responses: Array<Record<string, unknown>> = [
    {
      found: true,
      active: true,
      accident: { id: ACCIDENT_ID, status: "responding" },
    },
    { found: false, reason: "ACCOUNT_DELETION_IN_PROGRESS" },
    { found: false, reason: "ACCIDENT_NOT_FOUND" },
  ];

  const handler = createIncidentUpdatesHandler({
    authenticateRider: okAuth,
    nowMs: () => FIXED_NOW,
    recordLocation: () => Promise.resolve({ data: null, error: null }),
    registerEvidence: () => Promise.resolve({ data: null, error: null }),
    getIncidentStatus: () =>
      Promise.resolve({ data: responses.shift() ?? null, error: null }),
  });

  const makeStatusReq = () =>
    new Request("http://localhost/incident_updates", {
      method: "POST",
      headers: { Authorization: "Bearer valid-jwt" },
      body: JSON.stringify({ action: "get_status", accident_id: ACCIDENT_ID }),
    });

  assertEquals((await handler(makeStatusReq())).status, 200);
  assertEquals((await handler(makeStatusReq())).status, 403);
  assertEquals((await handler(makeStatusReq())).status, 404);
});
