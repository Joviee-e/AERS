function assertEquals(actual: unknown, expected: unknown): void {
  if (actual !== expected) {
    throw new Error(
      `Assertion failed: expected ${JSON.stringify(expected)}, got ${
        JSON.stringify(actual)
      }`,
    );
  }
}

function assertExists(value: unknown): void {
  if (value === null || value === undefined || value === "") {
    throw new Error("Assertion failed: expected value to exist");
  }
}

import { createResolveIncidentHandler } from "./resolve_incident/index.ts";
import { createDeactivateAccountHandler } from "./deactivate_account/index.ts";
import { createReactivateAccountHandler } from "./reactivate_account/index.ts";
import { createDeleteAccountHandler } from "./delete_account/index.ts";
import { createReconcileDeletionsHandler } from "./reconcile_account_deletions/index.ts";
import {
  createDeviceManagementHandler,
  sha256Hex,
} from "./device_management/index.ts";

const RIDER_ID = "11111111-1111-4111-8111-111111111111";
const ACCIDENT_ID = "22222222-2222-4222-8222-222222222222";
const DEVICE_ID = "33333333-3333-4333-8333-333333333333";

function okAuth(authHeader: string | null) {
  if (authHeader === "Bearer valid-token") {
    return Promise.resolve({ userId: RIDER_ID });
  }
  return Promise.resolve({ userId: null, error: "Invalid token" });
}

Deno.test("resolve_incident rejects unauthenticated and invalid inputs", async () => {
  const handler = createResolveIncidentHandler({
    authenticateRider: okAuth,
    resolveAccident: () =>
      Promise.resolve({
        data: {
          updated: true,
          accident_id: ACCIDENT_ID,
          status: "false_alarm",
          cancelled_notifications: 2,
        },
        error: null,
      }),
  });

  const unauthRes = await handler(
    new Request("http://localhost/resolve_incident", {
      method: "POST",
      body: JSON.stringify({
        accident_id: ACCIDENT_ID,
        resolution: "false_alarm",
      }),
    }),
  );
  assertEquals(unauthRes.status, 401);

  const badRes = await handler(
    new Request("http://localhost/resolve_incident", {
      method: "POST",
      headers: { Authorization: "Bearer valid-token" },
      body: JSON.stringify({
        accident_id: ACCIDENT_ID,
        resolution: "invalid",
      }),
    }),
  );
  assertEquals(badRes.status, 400);

  const okRes = await handler(
    new Request("http://localhost/resolve_incident", {
      method: "POST",
      headers: { Authorization: "Bearer valid-token" },
      body: JSON.stringify({
        accident_id: ACCIDENT_ID,
        resolution: "false_alarm",
      }),
    }),
  );
  assertEquals(okRes.status, 200);
  const json = await okRes.json();
  assertEquals(json.success, true);
  assertEquals(json.cancelled_notifications, 2);
});

Deno.test("deactivate_account handles active incident conflict and success", async () => {
  let signedOut = false;
  const handler = createDeactivateAccountHandler({
    authenticateRider: okAuth,
    setAccountStatus: (params) => {
      if (!params.p_cancel_active) {
        return Promise.resolve({
          data: { updated: false, reason: "ACTIVE_INCIDENT_EXISTS" },
          error: null,
        });
      }
      return Promise.resolve({
        data: { updated: true, account_status: "deactivated" },
        error: null,
      });
    },
    signOutUser: () => {
      signedOut = true;
      return Promise.resolve();
    },
  });

  const conflictRes = await handler(
    new Request("http://localhost/deactivate_account", {
      method: "POST",
      headers: { Authorization: "Bearer valid-token" },
      body: JSON.stringify({ cancel_active: false }),
    }),
  );
  assertEquals(conflictRes.status, 409);
  assertEquals(signedOut, false);

  const okRes = await handler(
    new Request("http://localhost/deactivate_account", {
      method: "POST",
      headers: { Authorization: "Bearer valid-token" },
      body: JSON.stringify({ cancel_active: true }),
    }),
  );
  assertEquals(okRes.status, 200);
  assertEquals(signedOut, true);
});

Deno.test("reactivate_account rejects deletion in progress and succeeds otherwise", async () => {
  let inDeletion = true;
  const handler = createReactivateAccountHandler({
    authenticateRider: okAuth,
    setAccountStatus: () =>
      Promise.resolve({
        data: inDeletion
          ? { updated: false, reason: "ACCOUNT_DELETION_IN_PROGRESS" }
          : { updated: true, account_status: "active" },
        error: null,
      }),
  });

  const blockedRes = await handler(
    new Request("http://localhost/reactivate_account", {
      method: "POST",
      headers: { Authorization: "Bearer valid-token" },
    }),
  );
  assertEquals(blockedRes.status, 409);

  inDeletion = false;
  const okRes = await handler(
    new Request("http://localhost/reactivate_account", {
      method: "POST",
      headers: { Authorization: "Bearer valid-token" },
    }),
  );
  assertEquals(okRes.status, 200);
});

Deno.test("delete_account completes full workflow and records partial failure", async () => {
  let failedReason = "";
  let failAuth = true;

  const handler = createDeleteAccountHandler({
    authenticateRider: okAuth,
    beginDeletion: () =>
      Promise.resolve({
        data: {
          rider_id: RIDER_ID,
          status: "pending",
          storage_cleaned: false,
          db_anonymized: false,
          auth_deleted: false,
          evidence_paths: ["rider/ev1.jpg"],
        },
        error: null,
      }),
    removeStorageObjects: () => Promise.resolve({ ok: true }),
    markStorageCleaned: () => Promise.resolve(true),
    finalizeDbDeletion: () =>
      Promise.resolve({
        data: { updated: true, db_anonymized: true },
        error: null,
      }),
    deleteAuthUser: () =>
      failAuth
        ? Promise.resolve({ ok: false, error: "auth timeout" })
        : Promise.resolve({ ok: true }),
    completeDeletionJob: () => Promise.resolve(true),
    failDeletionJob: (_id, msg) => {
      failedReason = msg;
      return Promise.resolve();
    },
  });

  const partialRes = await handler(
    new Request("http://localhost/delete_account", {
      method: "POST",
      headers: { Authorization: "Bearer valid-token" },
    }),
  );
  assertEquals(partialRes.status, 500);
  assertEquals(failedReason, "auth timeout");

  failAuth = false;
  const okRes = await handler(
    new Request("http://localhost/delete_account", {
      method: "POST",
      headers: { Authorization: "Bearer valid-token" },
    }),
  );
  assertEquals(okRes.status, 200);
  const json = await okRes.json();
  assertEquals(json.status, "completed");
});

Deno.test("reconcile_account_deletions requires worker secret and completes pending job", async () => {
  let completedToken: string | null = null;
  const handler = createReconcileDeletionsHandler({
    expectedSecret: "worker-secret-123",
    claimPendingJobs: () =>
      Promise.resolve({
        jobs: [
          {
            rider_id: RIDER_ID,
            claim_token: "44444444-4444-4444-8444-444444444444",
            storage_cleaned: true,
            db_anonymized: true,
            auth_deleted: false,
          },
        ],
        error: null,
      }),
    getEvidencePaths: () => Promise.resolve([]),
    removeStorageObjects: () => Promise.resolve({ ok: true }),
    markStorageCleaned: () => Promise.resolve(true),
    finalizeDbDeletion: () =>
      Promise.resolve({ data: { updated: true }, error: null }),
    deleteAuthUser: () => Promise.resolve({ ok: true }),
    completeDeletionJob: (_id, token) => {
      completedToken = token;
      return Promise.resolve(true);
    },
    failDeletionJob: () => Promise.resolve(),
  });

  const badAuth = await handler(
    new Request("http://localhost/reconcile_account_deletions", {
      method: "POST",
      headers: { "X-AERS-Worker-Secret": "wrong" },
    }),
  );
  assertEquals(badAuth.status, 401);

  const okRes = await handler(
    new Request("http://localhost/reconcile_account_deletions", {
      method: "POST",
      headers: { "X-AERS-Worker-Secret": "worker-secret-123" },
    }),
  );
  assertEquals(okRes.status, 200);
  const json = await okRes.json();
  assertEquals(json.completed, 1);
  assertEquals(completedToken, "44444444-4444-4444-8444-444444444444");
});

Deno.test("device_management hashes device_key server-side and authenticates heartbeat", async () => {
  let storedHash = "";
  const fixedSecret = "0123456789abcdef0123456789abcdef";

  const handler = createDeviceManagementHandler({
    authenticateRider: okAuth,
    generateSecret: () => fixedSecret,
    startPairing: (params) =>
      Promise.resolve({
        data: {
          started: true,
          device_id: DEVICE_ID,
          device_identifier: params.p_device_identifier,
        },
        error: null,
      }),
    confirmPairing: (params) => {
      storedHash = params.p_device_key_hash;
      return Promise.resolve({
        data: {
          confirmed: true,
          device_id: DEVICE_ID,
          device_status: "active",
        },
        error: null,
      });
    },
    recordHeartbeat: (params) => {
      if (params.p_device_key_hash !== storedHash) {
        return Promise.resolve({
          data: { accepted: false, reason: "INVALID_DEVICE_CREDENTIAL" },
          error: null,
        });
      }
      return Promise.resolve({
        data: { accepted: true, device_id: params.p_device_id },
        error: null,
      });
    },
    rotateCredential: () =>
      Promise.resolve({
        data: { rotated: true, device_id: DEVICE_ID },
        error: null,
      }),
    revokeDevice: () =>
      Promise.resolve({
        data: { revoked: true, device_id: DEVICE_ID },
        error: null,
      }),
  });

  const pairRes = await handler(
    new Request("http://localhost/device_management", {
      method: "POST",
      headers: { Authorization: "Bearer valid-token" },
      body: JSON.stringify({
        action: "confirm_pair",
        device_identifier: "ESP32-NODE-01",
      }),
    }),
  );
  assertEquals(pairRes.status, 200);
  const pairJson = await pairRes.json();
  assertEquals(pairJson.device_key, fixedSecret);
  assertExists(storedHash);
  assertEquals(storedHash, await sha256Hex(fixedSecret));

  const badHb = await handler(
    new Request("http://localhost/device_management", {
      method: "POST",
      body: JSON.stringify({
        action: "heartbeat",
        device_id: DEVICE_ID,
        rider_id: RIDER_ID,
        device_key: "wrong-key-0123456789",
        battery_percent: 88,
      }),
    }),
  );
  assertEquals(badHb.status, 401);

  const okHb = await handler(
    new Request("http://localhost/device_management", {
      method: "POST",
      body: JSON.stringify({
        action: "heartbeat",
        device_id: DEVICE_ID,
        rider_id: RIDER_ID,
        device_key: fixedSecret,
        battery_percent: 88,
      }),
    }),
  );
  assertEquals(okHb.status, 200);
});
