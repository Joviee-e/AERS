/**
 * Local-only signed webhook test trigger for AERS.
 *
 * Reads one fresh, unexecuted `notification_outbox` record from local PostgreSQL
 * (`127.0.0.1:5432/aers_test`), signs `${timestamp}.${event_id}.${rawBody}` using
 * `N8N_WEBHOOK_SECRET`, and posts to `http://127.0.0.1:5678/webhook/aers-emergency`.
 *
 * Usage:
 *   deno run --allow-net=127.0.0.1:5678 --allow-env --allow-run="C:\Program Files\PostgreSQL\17\bin\psql.exe" scripts\send_local_test_webhook.ts [--dry-run]
 */

const ALLOWED_PG_HOST = "127.0.0.1";
const ALLOWED_PG_PORT = 5432;
const ALLOWED_PG_DATABASE = "aers_test";
const TARGET_WEBHOOK_URL = "http://127.0.0.1:5678/webhook/aers-emergency";
const PSQL_PATH = Deno.env.get("PSQL_PATH") ??
  "C:\\Program Files\\PostgreSQL\\17\\bin\\psql.exe";

interface FreshOutboxData {
  event_id: string;
  event_type: string;
  idempotency_key: string;
  attempt: number;
  accident: {
    id: string;
    severity: string;
    status: string;
    detected_at: string;
    location: {
      latitude: number;
      longitude: number;
      accuracy_meters: number | null;
    };
  };
  rider: {
    id: string;
    full_name: string;
  } | null;
  notifications: Array<{
    notification_id: string;
    recipient_type: string;
    recipient_name: string;
    recipient_phone: string | null;
    notification_type: string;
  }>;
}

const FETCH_FRESH_OUTBOX_SQL = `
SELECT jsonb_build_object(
  'event_id', o.id,
  'event_type', o.event_type,
  'idempotency_key', o.idempotency_key,
  'attempt', o.attempts + 1,
  'accident', jsonb_build_object(
    'id', ae.id,
    'severity', ae.severity,
    'status', ae.status,
    'detected_at', ae.detected_at,
    'location', jsonb_build_object(
      'latitude', ae.latitude,
      'longitude', ae.longitude,
      'accuracy_meters', ae.location_accuracy
    )
  ),
  'rider', CASE
    WHEN r.id IS NULL THEN NULL
    ELSE jsonb_build_object(
      'id', r.id,
      'full_name', r.full_name
    )
  END,
  'notifications', COALESCE(
    (
      SELECT jsonb_agg(
        jsonb_build_object(
          'notification_id', en.id,
          'recipient_type', en.recipient_type,
          'recipient_name', en.recipient_name,
          'recipient_phone', en.recipient_phone,
          'notification_type', en.notification_type
        )
        ORDER BY en.id
      )
      FROM public.emergency_notifications AS en
      WHERE en.accident_id = ae.id
        AND en.id = ANY(o.notification_ids)
        AND en.status IN ('pending', 'queued')
        AND en.outcome_uncertain = FALSE
    ),
    '[]'::jsonb
  )
)::text
FROM public.notification_outbox AS o
JOIN public.accident_events AS ae
  ON ae.id = o.accident_id
LEFT JOIN public.riders AS r
  ON r.id = ae.rider_id
WHERE o.status = 'pending'
  AND ae.status NOT IN ('resolved', 'false_alarm')
  AND NOT EXISTS (
    SELECT 1
    FROM public.n8n_webhook_executions AS e
    WHERE e.idempotency_key = o.idempotency_key
       OR e.event_id = o.id
  )
  AND EXISTS (
    SELECT 1
    FROM public.emergency_notifications AS en
    WHERE en.accident_id = ae.id
      AND en.id = ANY(o.notification_ids)
      AND en.status IN ('pending', 'queued')
      AND en.outcome_uncertain = FALSE
  )
ORDER BY o.created_at DESC
LIMIT 1;
`;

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
  const sig = await crypto.subtle.sign("HMAC", key, encoder.encode(message));
  return Array.from(new Uint8Array(sig))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

async function fetchFreshOutboxRecord(
  pgUser: string,
  pgPassword: string,
): Promise<FreshOutboxData | null> {
  const cmd = new Deno.Command(PSQL_PATH, {
    args: [
      "-X",
      "-A",
      "-t",
      "-q",
      "-w",
      "-v",
      "ON_ERROR_STOP=1",
      "-h",
      ALLOWED_PG_HOST,
      "-p",
      String(ALLOWED_PG_PORT),
      "-U",
      pgUser,
      "-d",
      ALLOWED_PG_DATABASE,
    ],
    env: {
      PGPASSWORD: pgPassword,
    },
    stdin: "piped",
    stdout: "piped",
    stderr: "piped",
  });

  const child = cmd.spawn();
  const writer = child.stdin.getWriter();
  await writer.write(new TextEncoder().encode(FETCH_FRESH_OUTBOX_SQL));
  await writer.close();

  const output = await child.output();
  if (!output.success) {
    const errText = new TextDecoder().decode(output.stderr).trim();
    throw new Error(errText || "psql query failed");
  }

  const raw = new TextDecoder().decode(output.stdout).trim();
  if (!raw) {
    return null;
  }
  return JSON.parse(raw) as FreshOutboxData;
}

if (import.meta.main) {
  const isDryRun = Deno.args.includes("--dry-run") ||
    Deno.env.get("DRY_RUN")?.toLowerCase() === "true";

  const pgHost = (Deno.env.get("PGHOST") ?? ALLOWED_PG_HOST).trim();
  const pgPort = Number(
    (Deno.env.get("PGPORT") ?? String(ALLOWED_PG_PORT)).trim(),
  );
  const pgDatabase = (Deno.env.get("PGDATABASE") ?? ALLOWED_PG_DATABASE).trim();
  const pgUser = (Deno.env.get("PGUSER") ?? "postgres").trim();
  const pgPassword = Deno.env.get("PGPASSWORD") ?? "";
  const webhookSecret = (Deno.env.get("N8N_WEBHOOK_SECRET") ?? "").trim();

  if (
    pgHost !== ALLOWED_PG_HOST ||
    pgPort !== ALLOWED_PG_PORT ||
    pgDatabase !== ALLOWED_PG_DATABASE
  ) {
    console.error(
      `Refusing non-local database target (must be ${ALLOWED_PG_HOST}:${ALLOWED_PG_PORT}/${ALLOWED_PG_DATABASE})`,
    );
    Deno.exit(1);
  }

  if (!pgUser || !pgPassword || !webhookSecret) {
    console.error(
      "PGUSER, PGPASSWORD, and N8N_WEBHOOK_SECRET must be set in environment",
    );
    Deno.exit(1);
  }

  const record = await fetchFreshOutboxRecord(pgUser, pgPassword);
  if (!record) {
    console.error(
      "No fresh unexecuted outbox record found in aers_test. Run scripts/demo_local_aers.sql first.",
    );
    Deno.exit(1);
  }

  const timestampSeconds = Math.floor(Date.now() / 1000).toString();
  const payload = {
    event_id: record.event_id,
    event_type: record.event_type,
    idempotency_key: record.idempotency_key,
    attempt: record.attempt,
    timestamp: timestampSeconds,
    accident: record.accident,
    rider: record.rider,
    notifications: record.notifications,
  };

  const rawBody = JSON.stringify(payload);
  const signedMessage = `${timestampSeconds}.${record.event_id}.${rawBody}`;
  const signatureHex = await signPayloadHmacSha256(
    webhookSecret,
    signedMessage,
  );

  // Log only non-sensitive metadata (no secrets, phone numbers, or exact coordinates)
  console.log(
    JSON.stringify(
      {
        dry_run: isDryRun,
        target_url: TARGET_WEBHOOK_URL,
        event_id: record.event_id,
        idempotency_key: record.idempotency_key,
        accident_id: record.accident.id,
        notifications_count: record.notifications.length,
        timestamp: timestampSeconds,
        signature_present: true,
      },
      null,
      2,
    ),
  );

  if (isDryRun) {
    console.log("Dry-run complete. No HTTP request was sent.");
    Deno.exit(0);
  }

  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), 30_000);

  try {
    const response = await fetch(TARGET_WEBHOOK_URL, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-AERS-Event-Id": record.event_id,
        "X-AERS-Idempotency-Key": record.idempotency_key,
        "X-AERS-Timestamp": timestampSeconds,
        "X-AERS-Signature": `sha256=${signatureHex}`,
      },
      body: rawBody,
      signal: controller.signal,
    });

    const responseText = await response.text();
    console.log(`Webhook HTTP ${response.status}: ${responseText}`);
  } finally {
    clearTimeout(timeoutId);
  }
}
