import { createClient } from "npm:@supabase/supabase-js@2";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, apikey, content-type, x-client-info",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

function respond(status: number, body: Record<string, unknown>) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });
}

Deno.serve(async request => {
  if (request.method === "OPTIONS") {
    return new Response("ok", { headers: corsHeaders });
  }
  if (request.method !== "POST") {
    return respond(405, { error: "Method not allowed." });
  }

  const token = request.headers.get("Authorization")?.match(/^Bearer\s+(.+)$/i)?.[1];
  if (!token) return respond(401, { error: "Sign in to manage your FleetPro subscription." });

  const supabaseUrl = Deno.env.get("SUPABASE_URL");
  const anonKey = Deno.env.get("SUPABASE_ANON_KEY");
  const serviceRoleKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
  const razorpayKeyId = Deno.env.get("RAZORPAY_KEY_ID");
  const razorpayKeySecret = Deno.env.get("RAZORPAY_KEY_SECRET");
  if (!supabaseUrl || !anonKey || !serviceRoleKey || !razorpayKeyId || !razorpayKeySecret) {
    return respond(500, { error: "Razorpay subscriptions are not configured on the server." });
  }

  let interval: "monthly" | "annual";
  try {
    const body: unknown = await request.json();
    if (!body || typeof body !== "object" || !("interval" in body) ||
      !["monthly", "annual"].includes(String(body.interval))) {
      return respond(400, { error: "Choose a valid monthly or annual billing interval." });
    }
    interval = body.interval === "annual" ? "annual" : "monthly";
  } catch {
    return respond(400, { error: "Request body must be valid JSON." });
  }

  const planId = Deno.env.get(
    interval === "monthly" ? "RAZORPAY_PLAN_MONTHLY_ID" : "RAZORPAY_PLAN_ANNUAL_ID",
  );
  if (!planId) {
    return respond(503, { error: `The Razorpay ${interval} plan is not configured yet.` });
  }

  const userClient = createClient(supabaseUrl, anonKey, {
    auth: { autoRefreshToken: false, persistSession: false },
  });
  const adminClient = createClient(supabaseUrl, serviceRoleKey, {
    auth: { autoRefreshToken: false, persistSession: false },
  });

  let checkoutClaim: {
    ownerId: string;
    interval: "monthly" | "annual";
    previousStatus: string;
    previousInterval: string | null;
  } | null = null;

  try {
    const { data: userData, error: userError } = await userClient.auth.getUser(token);
    if (userError || !userData.user) {
      return respond(401, { error: "Your session is invalid. Sign in again." });
    }

    const { data: access, error: accessError } = await adminClient
      .from("fleet_access")
      .select("owner_id, role")
      .eq("user_id", userData.user.id)
      .maybeSingle();
    if (accessError) throw accessError;
    if (!access || access.role !== "admin" || access.owner_id !== userData.user.id) {
      return respond(403, { error: "Only a FleetPro business owner can manage a subscription." });
    }

    const { data: current, error: currentError } = await adminClient
      .from("owner_subscriptions")
      .select("status, plan_interval, checkout_url")
      .eq("owner_id", userData.user.id)
      .maybeSingle();
    if (currentError) throw currentError;
    if (!current) return respond(404, { error: "The FleetPro subscription record is missing." });
    if (current.status === "active") {
      return respond(409, { error: "This FleetPro subscription is already active." });
    }
    if (current.status === "pending" && current.checkout_url) {
      if (current.plan_interval !== interval) {
        return respond(409, {
          error: `A ${current.plan_interval} checkout is already pending. Select that interval or complete it before switching plans.`,
        });
      }
      return respond(200, { checkoutUrl: current.checkout_url });
    }

    const { data: claimed, error: claimError } = await adminClient.rpc(
      "claim_owner_subscription_checkout",
      { p_owner_id: userData.user.id, p_plan_interval: interval },
    );
    if (claimError) throw claimError;
    if (!claimed) {
      const { data: latest, error: latestError } = await adminClient
        .from("owner_subscriptions")
        .select("status, plan_interval, checkout_url")
        .eq("owner_id", userData.user.id)
        .maybeSingle();
      if (latestError) throw latestError;
      if (latest?.status === "pending" && latest.checkout_url &&
          latest.plan_interval === interval) {
        return respond(200, { checkoutUrl: latest.checkout_url });
      }
      if (latest?.status === "pending" && latest.checkout_url) {
        return respond(409, {
          error: `A ${latest.plan_interval} checkout is already pending. Select that interval or complete it before switching plans.`,
        });
      }
      return respond(409, { error: "Subscription checkout is already being prepared. Try again shortly." });
    }

    checkoutClaim = {
      ownerId: userData.user.id,
      interval,
      previousStatus: current.status,
      previousInterval: current.plan_interval,
    };

    const razorpayResponse = await fetch("https://api.razorpay.com/v1/subscriptions", {
      method: "POST",
      headers: {
        Authorization: `Basic ${btoa(`${razorpayKeyId}:${razorpayKeySecret}`)}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        plan_id: planId,
        total_count: interval === "monthly" ? 1200 : 100,
        quantity: 1,
        customer_notify: false,
        notes: {
          fleet_owner_id: userData.user.id,
          plan_interval: interval,
        },
      }),
    });
    const razorpayResult = await razorpayResponse.json();
    if (!razorpayResponse.ok) {
      console.error("Razorpay subscription creation failed.", razorpayResult);
      const { error: releaseError } = await adminClient.rpc("release_owner_subscription_checkout", {
        p_owner_id: checkoutClaim.ownerId,
        p_plan_interval: checkoutClaim.interval,
        p_previous_status: checkoutClaim.previousStatus,
        p_previous_interval: checkoutClaim.previousInterval,
      });
      if (releaseError) throw releaseError;
      checkoutClaim = null;
      return respond(502, {
        error: typeof razorpayResult?.error?.description === "string"
          ? razorpayResult.error.description
          : "Razorpay could not create the subscription. Try again later.",
      });
    }
    if (typeof razorpayResult.id !== "string" ||
        typeof razorpayResult.short_url !== "string" ||
        !razorpayResult.short_url.startsWith("https://")) {
      throw new Error("Razorpay returned an incomplete subscription checkout.");
    }

    const { error: updateError } = await adminClient
      .from("owner_subscriptions")
      .update({
        status: "pending",
        plan_interval: interval,
        razorpay_subscription_id: razorpayResult.id,
        checkout_url: razorpayResult.short_url,
        checkout_started_at: null,
        cancel_at_period_end: false,
        updated_at: new Date().toISOString(),
      })
      .eq("owner_id", userData.user.id);
    if (updateError) throw updateError;

    checkoutClaim = null;
    return respond(200, { checkoutUrl: razorpayResult.short_url });
  } catch (error) {
    if (checkoutClaim) {
      const { error: releaseError } = await adminClient.rpc(
        "release_owner_subscription_checkout",
        {
          p_owner_id: checkoutClaim.ownerId,
          p_plan_interval: checkoutClaim.interval,
          p_previous_status: checkoutClaim.previousStatus,
          p_previous_interval: checkoutClaim.previousInterval,
        },
      );
      if (releaseError) console.error("Could not release subscription checkout claim.", releaseError);
    }
    console.error("Razorpay subscription request failed.", error);
    return respond(500, {
      error: error instanceof Error ? error.message : "Could not create the subscription.",
    });
  }
});
