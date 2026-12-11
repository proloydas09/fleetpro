import { createClient } from "npm:@supabase/supabase-js@2";

function bytesToHex(bytes: Uint8Array): string {
  return Array.from(bytes, byte => byte.toString(16).padStart(2, "0")).join("");
}

async function signBody(body: string, secret: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const signature = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(body));
  return bytesToHex(new Uint8Array(signature));
}

function signaturesMatch(expected: string, received: string): boolean {
  if (!/^[a-f0-9]{64}$/i.test(received) || expected.length !== received.length) return false;
  let mismatch = 0;
  for (let index = 0; index < expected.length; index += 1) {
    mismatch |= expected.charCodeAt(index) ^ received.toLowerCase().charCodeAt(index);
  }
  return mismatch === 0;
}

Deno.serve(async request => {
  if (request.method !== "POST") {
    return new Response("Method not allowed.", { status: 405 });
  }

  const webhookSecret = Deno.env.get("RAZORPAY_WEBHOOK_SECRET");
  const supabaseUrl = Deno.env.get("SUPABASE_URL");
  const serviceRoleKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
  if (!webhookSecret || !supabaseUrl || !serviceRoleKey) {
    return new Response("Webhook is not configured.", { status: 500 });
  }

  const rawBody = await request.text();
  const receivedSignature = request.headers.get("x-razorpay-signature") || "";
  const expectedSignature = await signBody(rawBody, webhookSecret);
  if (!signaturesMatch(expectedSignature, receivedSignature)) {
    return new Response("Invalid webhook signature.", { status: 401 });
  }

  let event: Record<string, unknown>;
  try {
    event = JSON.parse(rawBody);
  } catch {
    return new Response("Invalid JSON payload.", { status: 400 });
  }

  const eventName = typeof event.event === "string" ? event.event : "";
  const payload = event.payload && typeof event.payload === "object"
    ? event.payload as Record<string, unknown>
    : {};
  const subscriptionPayload = payload.subscription && typeof payload.subscription === "object"
    ? payload.subscription as Record<string, unknown>
    : null;
  const subscriptionEntity = subscriptionPayload?.entity &&
      typeof subscriptionPayload.entity === "object"
    ? subscriptionPayload.entity as Record<string, unknown>
    : null;
  const paymentPayload = payload.payment && typeof payload.payment === "object"
    ? payload.payment as Record<string, unknown>
    : null;
  const paymentEntity = paymentPayload?.entity && typeof paymentPayload.entity === "object"
    ? paymentPayload.entity as Record<string, unknown>
    : null;
  const subscriptionId = typeof subscriptionEntity?.id === "string"
    ? subscriptionEntity.id
    : typeof paymentEntity?.subscription_id === "string"
      ? paymentEntity.subscription_id
      : "";

  const statusByEvent: Record<string, string> = {
    "subscription.authenticated": "pending",
    "subscription.pending": "pending",
    "subscription.activated": "active",
    "subscription.charged": "active",
    "subscription.resumed": "active",
    "subscription.halted": "past_due",
    "payment.failed": "past_due",
    "subscription.paused": "cancelled",
    "subscription.cancelled": "cancelled",
    "subscription.completed": "expired",
    "subscription.expired": "expired",
  };
  const status = statusByEvent[eventName];
  if (!status) return new Response("Event ignored.", { status: 200 });
  if (!subscriptionId) return new Response("Subscription ID missing.", { status: 400 });

  const adminClient = createClient(supabaseUrl, serviceRoleKey, {
    auth: { autoRefreshToken: false, persistSession: false },
  });
  const currentEnd = typeof subscriptionEntity?.current_end === "number"
    ? new Date(subscriptionEntity.current_end * 1000).toISOString()
    : null;
  const updates: Record<string, unknown> = {
    status,
    cancel_at_period_end: subscriptionEntity?.cancel_at_cycle_end === true,
    updated_at: new Date().toISOString(),
  };
  if (currentEnd) updates.current_period_end = currentEnd;
  if (status !== "pending") updates.checkout_url = null;
  const { data, error } = await adminClient
    .from("owner_subscriptions")
    .update(updates)
    .eq("razorpay_subscription_id", subscriptionId)
    .select("owner_id")
    .maybeSingle();

  if (error) {
    console.error("Could not update FleetPro subscription from webhook.", error);
    return new Response("Subscription update failed.", { status: 500 });
  }
  if (!data) return new Response("Subscription not found.", { status: 404 });

  return new Response("Webhook processed.", { status: 200 });
});
