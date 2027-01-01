/**
 * Local-only Deno HTTP adapter for AERS n8n_idempotency.
 *
 * Bridges local n8n (http://localhost:5678) to local PostgreSQL 17 (127.0.0.1:5432, aers_test)
 * without Docker or Supabase Cloud, reusing `createIdempotencyHandler` directly.
 */
import {
  createIdempotencyHandler,
  type RpcCaller,
} from "../supabase/functions/n8n_idempotency/handler.ts";

const BIND_HOST = "127.0.0.1";
const BIND_PORT = 54321;
const ALLOWED_PG_HOST = "127.0.0.1";
const ALLOWED_PG_PORT = 5432;
const ALLOWED_PG_DATABASE = "aers_test";
const ENDPOINT_PATH = "/functions/v1/n8n_idempotency";
const PSQL_PATH = Deno.env.get("PSQL_PATH") ??
  "C:\\Program Files\\PostgreSQL\\17\\bin\\psql.exe";

const ALLOWED_RPCS: Record<string, string> = {
  acquire_n8n_webhook_execution: `
    WITH args AS (
      SELECT convert_from(decode($1, 'base64'), 'UTF8')::jsonb AS j
    )
    SELECT public.acquire_n8n_webhook_execution(
      (j->>'p_event_id')::uuid,
      j->>'p_idempotency_key',
      (j->>'p_accident_id')::uuid,
      (j->>'p_lease_seconds')::integer
    )::text FROM args;
  `,
  claim_eligible_notifications: `
    WITH args AS (
      SELECT convert_from(decode($1, 'base64'), 'UTF8')::jsonb AS j
    )
    SELECT public.claim_eligible_notifications(
      (j->>'p_accident_id')::uuid,
      ARRAY(SELECT jsonb_array_elements_text(COALESCE(j->'p_notification_ids', '[]'::jsonb)))::uuid[],
      (j->>'p_execution_token')::uuid,
      (j->>'p_claim_seconds')::integer
    )::text FROM args;
  `,
  begin_notification_provider_call: `
    WITH args AS (
      SELECT convert_from(decode($1, 'base64'), 'UTF8')::jsonb AS j
    )
    SELECT public.begin_notification_provider_call(
      (j->>'p_notification_id')::uuid,
      (j->>'p_execution_token')::uuid,
      (j->>'p_dispatch_claim_token')::uuid,
      j->>'p_provider_name'
    )::text FROM args;
  `,
  record_notification_dispatch_result: `
    WITH args AS (
      SELECT convert_from(decode($1, 'base64'), 'UTF8')::jsonb AS j
    )
    SELECT public.record_notification_dispatch_result(
      (j->>'p_notification_id')::uuid,
      (j->>'p_execution_token')::uuid,
      (j->>'p_dispatch_claim_token')::uuid,
      j->>'p_outcome',
      j->>'p_provider_call_id',
      j->>'p_error'
    )::text FROM args;
  `,
  complete_n8n_webhook_execution: `
    WITH args AS (
      SELECT convert_from(decode($1, 'base64'), 'UTF8')::jsonb AS j
    )
    SELECT public.complete_n8n_webhook_execution(
      j->>'p_idempotency_key',
      (j->>'p_execution_token')::uuid
    )::text FROM args;
  `,
  fail_n8n_webhook_execution: `
    WITH args AS (
      SELECT convert_from(decode($1, 'base64'), 'UTF8')::jsonb AS j
    )
    SELECT public.fail_n8n_webhook_execution(
      j->>'p_idempotency_key',
      (j->>'p_execution_token')::uuid,
      j->>'p_error'
    )::text FROM args;
  `,
  find_nearest_hospitals_for_accident: `
    WITH args AS (
      SELECT convert_from(decode($1, 'base64'), 'UTF8')::jsonb AS j
    )
    SELECT public.find_nearest_hospitals_for_accident(
      (j->>'p_accident_id')::uuid,
      (j->>'p_execution_token')::uuid,
      (j->>'p_limit')::integer
    )::text FROM args;
  `,
  record_hospital_dispatch: `
    WITH args AS (
      SELECT convert_from(decode($1, 'base64'), 'UTF8')::jsonb AS j
    )
    SELECT public.record_hospital_dispatch(
      (j->>'p_accident_id')::uuid,
      (j->>'p_execution_token')::uuid,
      (j->>'p_hospital_id')::uuid,
      j->>'p_hospital_name',
      j->>'p_hospital_phone',
      j->>'p_outcome',
      j->>'p_dispatch_reference',
      j->>'p_failure_reason'
    )::text FROM args;
  `,
};

function encodeBase64Utf8(value: string): string {
  const bytes = new TextEncoder().encode(value);
  let binary = "";
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary);
}

export function validateLocalConfig(env: {
  pgHost: string;
  pgPort: number;
  pgDatabase: string;
  pgUser: string;
  pgPassword: string;
  idempotencySecret: string;
}): void {
  if (env.pgHost !== ALLOWED_PG_HOST) {
    throw new Error(
      `Refusing non-local database host: expected ${ALLOWED_PG_HOST}`,
    );
  }
  if (env.pgPort !== ALLOWED_PG_PORT) {
    throw new Error(
      `Refusing unexpected database port: expected ${ALLOWED_PG_PORT}`,
    );
  }
  if (env.pgDatabase !== ALLOWED_PG_DATABASE) {
    throw new Error(
      `Refusing unexpected database name: expected ${ALLOWED_PG_DATABASE}`,
    );
  }
  if (!env.pgUser || !env.pgPassword) {
    throw new Error("PGUSER and PGPASSWORD must be set");
  }
  if (!env.idempotencySecret) {
    throw new Error("N8N_IDEMPOTENCY_SECRET must be set");
  }
}

export function createPgRpcCaller(
  execSql: (sql: string, base64JsonArgs: string) => Promise<string>,
): RpcCaller {
  return async (fnName, args) => {
    const sqlTemplate = Object.hasOwn(ALLOWED_RPCS, fnName)
      ? ALLOWED_RPCS[fnName]
      : undefined;

    if (!sqlTemplate) {
      return {
        data: null,
        error: { message: "Unsupported RPC function" },
      };
    }

    try {
      const b64 = encodeBase64Utf8(JSON.stringify(args));
      const rawOutput = await execSql(sqlTemplate, b64);
      const trimmed = rawOutput.trim();
      return {
        data: trimmed ? JSON.parse(trimmed) : null,
        error: null,
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : "Database query failed";
      return {
        data: null,
        error: { message: msg },
      };
    }
  };
}

async function runPsql(
  pgUser: string,
  pgPassword: string,
  sqlTemplate: string,
  base64JsonArgs: string,
): Promise<string> {
  // Base64 contains only [A-Za-z0-9+/=] so binding via $1 literal replacement is safe
  const sql = sqlTemplate.replace("$1", `'${base64JsonArgs}'`);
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
  await writer.write(new TextEncoder().encode(sql));
  await writer.close();

  const output = await child.output();
  if (!output.success) {
    const errText = new TextDecoder().decode(output.stderr).trim();
    throw new Error(errText || "psql execution failed");
  }
  return new TextDecoder().decode(output.stdout);
}

if (import.meta.main) {
  const pgHost = (Deno.env.get("PGHOST") ?? ALLOWED_PG_HOST).trim();
  const pgPort = Number(
    (Deno.env.get("PGPORT") ?? String(ALLOWED_PG_PORT)).trim(),
  );
  const pgDatabase = (Deno.env.get("PGDATABASE") ?? ALLOWED_PG_DATABASE).trim();
  const pgUser = (Deno.env.get("PGUSER") ?? "postgres").trim();
  const pgPassword = Deno.env.get("PGPASSWORD") ?? "";
  const idempotencySecret = (Deno.env.get("N8N_IDEMPOTENCY_SECRET") ?? "")
    .trim();

  try {
    validateLocalConfig({
      pgHost,
      pgPort,
      pgDatabase,
      pgUser,
      pgPassword,
      idempotencySecret,
    });
  } catch (err) {
    console.error(
      "Local adapter startup rejected:",
      err instanceof Error ? err.message : "Invalid configuration",
    );
    Deno.exit(1);
  }

  const handler = createIdempotencyHandler({
    expectedSecret: idempotencySecret,
    callRpc: createPgRpcCaller((sql, b64) =>
      runPsql(pgUser, pgPassword, sql, b64)
    ),
  });

  console.log(
    `AERS local idempotency adapter listening on http://${BIND_HOST}:${BIND_PORT}${ENDPOINT_PATH} (DB: ${pgHost}:${pgPort}/${pgDatabase})`,
  );

  Deno.serve(
    { hostname: BIND_HOST, port: BIND_PORT },
    async (req: Request): Promise<Response> => {
      const url = new URL(req.url);
      if (url.pathname !== ENDPOINT_PATH) {
        return new Response(
          JSON.stringify({ success: false, error: "Not found" }),
          {
            status: 404,
            headers: {
              "Content-Type": "application/json",
              "Cache-Control": "no-store",
            },
          },
        );
      }
      return await handler(req);
    },
  );
}
