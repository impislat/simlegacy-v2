import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "npm:@supabase/supabase-js@2";

function getServiceKey() {
  const legacy = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
  if (legacy) return legacy;
  const secretKeys = Deno.env.get("SUPABASE_SECRET_KEYS");
  return secretKeys ? JSON.parse(secretKeys).default : "";
}

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

Deno.serve(async (req: Request) => {
  if (req.method !== "POST") return json({ error: "Method not allowed" }, 405);

  try {
    const supabaseUrl = Deno.env.get("SUPABASE_URL");
    const serviceKey = getServiceKey();
    const shopId = Deno.env.get("YOOKASSA_SHOP_ID") || "1545672";
    const yookassaSecret = Deno.env.get("YOOKASSA_SECRET_KEY");
    if (!supabaseUrl || !serviceKey || !yookassaSecret) {
      console.error("Webhook secrets are not configured");
      return json({ error: "Not configured" }, 503);
    }

    const notification = await req.json();
    if (notification?.event !== "payment.succeeded" && notification?.event !== "payment.canceled") {
      return json({ ok: true, ignored: true });
    }
    const notifiedPaymentId = notification?.object?.id;
    if (typeof notifiedPaymentId !== "string") return json({ error: "Missing payment id" }, 400);

    // Never trust the notification body alone: fetch the current payment from YooKassa.
    const verifyResponse = await fetch("https://api.yookassa.ru/v3/payments/" + encodeURIComponent(notifiedPaymentId), {
      headers: { "Authorization": "Basic " + btoa(shopId + ":" + yookassaSecret) },
    });
    if (!verifyResponse.ok) {
      console.error("YooKassa payment verification failed", verifyResponse.status);
      return json({ error: "Payment verification failed" }, 502);
    }
    const payment = await verifyResponse.json();
    const admin = createClient(supabaseUrl, serviceKey, {
      auth: { persistSession: false, autoRefreshToken: false },
    });

    const orderId = payment?.metadata?.order_id;
    const userId = payment?.metadata?.user_id;
    if (typeof orderId !== "string" || typeof userId !== "string") {
      return json({ error: "Payment metadata is incomplete" }, 400);
    }

    const { data: order, error: orderError } = await admin
      .from("payment_orders")
      .select("id,user_id,amount_rub,currency,status,provider_payment_id")
      .eq("id", orderId)
      .maybeSingle();
    if (orderError || !order || order.user_id !== userId || order.provider_payment_id !== payment.id) {
      console.error("Payment does not match a SimLegacy order");
      return json({ error: "Order mismatch" }, 400);
    }

    if (payment.status === "canceled" || notification.event === "payment.canceled") {
      if (order.status === "pending") {
        await admin.from("payment_orders").update({ status: "canceled" }).eq("id", orderId);
        await admin.from("trial_redemptions").delete().eq("order_id", orderId).eq("status", "pending");
      }
      return json({ ok: true, canceled: true });
    }

    const paidCents = Math.round(Number(payment?.amount?.value) * 100);
    if (payment.status !== "succeeded" || payment.paid !== true ||
        payment.amount?.currency !== "RUB" || order.currency !== "RUB" ||
        paidCents !== order.amount_rub * 100) {
      return json({ error: "Payment amount or status mismatch" }, 400);
    }

    const { data: activated, error: activateError } = await admin.rpc(
      "simlegacy_activate_yookassa_order",
      { p_order_id: orderId, p_payment_id: payment.id },
    );
    if (activateError || activated !== true) {
      console.error("Subscription activation failed", activateError?.message || "order not activated");
      return json({ error: "Subscription activation failed" }, 500);
    }

    return json({ ok: true, activated: true });
  } catch (error) {
    console.error("YooKassa webhook error", error);
    return json({ error: "Webhook processing failed" }, 500);
  }
});