
import { createClient } from "@supabase/supabase-js";

const corsHeaders = {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Headers":
        "authorization, x-client-info, apikey, content-type",
    "Access-Control-Allow-Methods": "POST, OPTIONS",
};

function jsonResponse(data: unknown, status = 200): Response {
    return new Response(JSON.stringify(data), {
        status,
        headers: {
            ...corsHeaders,
            "Content-Type": "application/json",
        },
    });
}

Deno.serve(async (req: Request): Promise<Response> => {
    // Handle CORS preflight
    if (req.method === "OPTIONS") {
        return new Response("ok", { headers: corsHeaders });
    }

    if (req.method !== "POST") {
        return jsonResponse(
            { success: false, error: "Method not allowed" },
            405,
        );
    }

    try {
        // 1. Read server environment variables
        const supabaseUrl = Deno.env.get("SUPABASE_URL");
        const anonKey = Deno.env.get("SUPABASE_ANON_KEY");
        const serviceRoleKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");

        if (!supabaseUrl || !anonKey || !serviceRoleKey) {
            console.error("Missing Supabase environment configuration");

            return jsonResponse(
                { success: false, error: "Server configuration incomplete" },
                500,
            );
        }

        // 2. Authenticate rider
        const authHeader = req.headers.get("Authorization");

        if (!authHeader?.startsWith("Bearer ")) {
            return jsonResponse(
                { success: false, error: "Authentication required" },
                401,
            );
        }

        const token = authHeader.slice(7);

        const userClient = createClient(supabaseUrl, anonKey, {
            auth: {
                persistSession: false,
                autoRefreshToken: false,
            },
        });

        const { data: userData, error: authError } =
            await userClient.auth.getUser(token);

        if (authError || !userData.user) {
            return jsonResponse(
                { success: false, error: "Invalid authentication" },
                401,
            );
        }

        const riderId = userData.user.id;

        // 3. Validate request body
        let body: unknown;

        try {
            body = await req.json();
        } catch {
            return jsonResponse(
                { success: false, error: "Invalid JSON request body" },
                400,
            );
        }

        if (
            typeof body !== "object" ||
            body === null ||
            !("accident_id" in body) ||
            typeof body.accident_id !== "string"
        ) {
            return jsonResponse(
                { success: false, error: "Valid accident_id is required" },
                400,
            );
        }

        const accidentId = body.accident_id;

        const uuidPattern =
            /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

        if (!uuidPattern.test(accidentId)) {
            return jsonResponse(
                { success: false, error: "Invalid accident_id format" },
                400,
            );
        }

        // 4. Create privileged server-side client
        const admin = createClient(supabaseUrl, serviceRoleKey, {
            auth: {
                persistSession: false,
                autoRefreshToken: false,
            },
        });

        // 5. Atomically create notification records and outbox event
        const { data: result, error: rpcError } = await admin.rpc(
            "create_atomic_notification_jobs",
            {
                p_accident_id: accidentId,
                p_rider_id: riderId,
            },
        );

        if (rpcError) {
            console.error("Notification job creation failed:", rpcError);

            if (
                rpcError.message.includes("No emergency contacts configured")
            ) {
                return jsonResponse(
                    {
                        success: false,
                        error: "No emergency contacts are configured",
                    },
                    400,
                );
            }

            if (
                rpcError.message.includes("Accident not found")
            ) {
                return jsonResponse(
                    {
                        success: false,
                        error: "Accident not found or access denied",
                    },
                    404,
                );
            }

            return jsonResponse(
                {
                    success: false,
                    error: "Could not create notification jobs",
                },
                500,
            );
        }

        // 6. Return queue information
        return jsonResponse({
            success: true,
            message: "Emergency notification jobs created successfully",
            accident_id: accidentId,
            outbox_id: result.outbox_id,
            notifications_created: result.notifications_count,
            notification_ids: result.notification_ids,
            status: "pending",
        });
    } catch (error) {
        console.error("Unexpected notification function error:", error);

        return jsonResponse(
            {
                success: false,
                error: "Internal server error",
            },
            500,
        );
    }
});
