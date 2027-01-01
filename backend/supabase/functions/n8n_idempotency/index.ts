/**
 * AERS n8n Idempotency Edge Function
 *
 * Security & Gateway Notes:
 * - Keeps SUPABASE_SERVICE_ROLE_KEY and N8N_IDEMPOTENCY_SECRET strictly server-side.
 * - Authenticates callers using constant-time verification of `x-aers-idempotency-secret`
 *   (or `Authorization: Bearer <N8N_IDEMPOTENCY_SECRET>`).
 * - Deploy with `--no-verify-jwt` when n8n sends only `x-aers-idempotency-secret`, OR
 *   if Supabase gateway JWT verification is enabled, have n8n send both
 *   `Authorization: Bearer <SUPABASE_ANON_KEY>` and `x-aers-idempotency-secret`.
 */
import { createClient } from "@supabase/supabase-js";
import { createIdempotencyHandler } from "./handler.ts";

Deno.serve(async (req: Request): Promise<Response> => {
  const supabaseUrl = Deno.env.get("SUPABASE_URL")?.trim();
  const serviceRoleKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")?.trim();
  const idempotencySecret = Deno.env.get("N8N_IDEMPOTENCY_SECRET")?.trim();

  if (!supabaseUrl || !serviceRoleKey || !idempotencySecret) {
    console.error(
      "Missing required n8n_idempotency environment configuration",
    );
    return new Response(
      JSON.stringify({
        success: false,
        error: "Server configuration incomplete",
      }),
      {
        status: 500,
        headers: {
          "Content-Type": "application/json",
          "Cache-Control": "no-store",
        },
      },
    );
  }

  const admin = createClient(supabaseUrl, serviceRoleKey, {
    auth: {
      persistSession: false,
      autoRefreshToken: false,
    },
  });

  const handler = createIdempotencyHandler({
    expectedSecret: idempotencySecret,
    callRpc: async (fnName, args) => {
      const { data, error } = await admin.rpc(fnName, args);
      return {
        data,
        error: error ? { message: error.message } : null,
      };
    },
  });

  return await handler(req);
});
