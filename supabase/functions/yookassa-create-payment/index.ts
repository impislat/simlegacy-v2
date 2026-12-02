import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "npm:@supabase/supabase-js@2";

const corsHeaders = {
  "Access-Control-Allow-Origin": "https://simlegacy.ru",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Vary": "Origin",
};

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...corsHeaders, "Content-Type": "application/json" } });

function getSupabaseKeys() {
  const publishable = Deno.env.get("SUPABASE_PUBLISHABLE_KEYS");
  const secret = Deno.env.get("SUPABASE_SECRET_KEYS");
  const anonKey = Deno.env.get("SUPABASE_ANON_KEY") ||
    (publishable ? JSON.parse(publishable).default : "");
  const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ||
    (secret ? JSON.parse(secret).default : "");
  return { anonKey, serviceKey };
}

const PLANS = {
  month: { amount: 199, months: 1, label: "1 месяц" },
  half: { amount: 999, months: 6, label: "6 месяцев" },
  year: { amount: 1799, months: 12, label: "12 месяцев" },
  trial: { amount: 1, months: 0, days: 1, label: "Пробный Pro — 1 день" },
} as const;

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });
  if (req.method !== "POST") return json({ error: "Method not allowed" }, 405);

  try {
    const authHeader = req.headers.get("Authorization") || "";
    const token = authHeader.replace(/^Bearer\s+/i, "");
    if (!token) return json({ error: "Требуется войти в аккаунт SimLegacy." }, 401);

    const supabaseUrl = Deno.env.get("SUPABASE_URL");
    const { anonKey, serviceKey } = getSupabaseKeys();
    const shopId = Deno.env.get("YOOKASSA_SHOP_ID") || "1545672";
    const yookassaSecret = Deno.env.get("YOOKASSA_SECRET_KEY");
    if (!supabaseUrl || !anonKey || !serviceKey) {
      return json({ error: "Сервер Supabase ещё не настроен для платежей." }, 503);
    }
    if (!yookassaSecret) {
      return json({ error: "Не задан серверный секрет ЮKassa (YOOKASSA_SECRET_KEY)." }, 503);
    }

    const userClient = createClient(supabaseUrl, anonKey, {
      auth: { persistSession: false, autoRefreshToken: false },
    });
    const { data: userData, error: userError } = await userClient.auth.getUser(token);
    if (userError || !userData.user) return json({ error: "Сессия истекла. Войдите в аккаунт снова." }, 401);

    const body = await req.json().catch(() => ({}));
    const plan = PLANS[(body?.period || "") as keyof typeof PLANS];
    if (!plan) return json({ error: "Выберите период подписки." }, 400);

    const admin = createClient(supabaseUrl, serviceKey, {
      auth: { persistSession: false, autoRefreshToken: false },
    });
    if (body.period === "trial") {
      const { data: existingTrial, error: trialReadError } = await admin
        .from("trial_redemptions").select("user_id,status").eq("user_id", userData.user.id).maybeSingle();
      if (trialReadError) return json({ error: "Не удалось проверить доступность пробного периода." }, 500);
      if (existingTrial) return json({ error: "Пробный период уже использован или оформляется. Он доступен один раз." }, 409);
      const trialOrderId = crypto.randomUUID();
      const trialIdempotence = crypto.randomUUID();
      const { error: trialInsertError } = await admin.from("payment_orders").insert({
        id: trialOrderId, user_id: userData.user.id, provider: "yookassa", plan: "pro",
        period_key: "trial", period_months: 0, period_days: 1, amount_rub: 1,
        currency: "RUB", status: "pending", idempotence_key: trialIdempotence,
      });
      if (trialInsertError) return json({ error: "Не удалось создать заказ пробного периода." }, 500);
      const { error: reserveError } = await admin.from("trial_redemptions").insert({
        user_id: userData.user.id, order_id: trialOrderId, status: "pending",
      });
      if (reserveError) {
        await admin.from("payment_orders").update({status:"canceled"}).eq("id",trialOrderId);
        return json({ error: "Пробный период уже оформлялся. Один аккаунт — одна попытка." }, 409);
      }
      const trialPaymentResponse = await fetch("https://api.yookassa.ru/v3/payments", {
        method: "POST",
        headers: { "Authorization": "Basic " + btoa(shopId + ":" + yookassaSecret), "Idempotence-Key": trialIdempotence, "Content-Type": "application/json" },
        body: JSON.stringify({
          amount: { value: "1.00", currency: "RUB" }, capture: true,
          confirmation: { type: "redirect", return_url: "https://simlegacy.ru/?payment=return" },
          description: "SimLegacy Pro — пробный доступ на 1 день",
          metadata: { order_id: trialOrderId, user_id: userData.user.id, period_key: "trial" },
        }),
      });
      const trialPayment = await trialPaymentResponse.json().catch(() => ({}));
      if (!trialPaymentResponse.ok || !trialPayment.id || !trialPayment.confirmation?.confirmation_url) {
        await admin.from("trial_redemptions").delete().eq("user_id", userData.user.id).eq("order_id", trialOrderId);
        await admin.from("payment_orders").update({status:"canceled"}).eq("id",trialOrderId);
        return json({ error: "ЮKassa не смогла создать платёж пробного периода." }, 502);
      }
      await admin.from("payment_orders").update({
        provider_payment_id: trialPayment.id, confirmation_url: trialPayment.confirmation.confirmation_url,
      }).eq("id", trialOrderId);
      return json({ confirmation_url: trialPayment.confirmation.confirmation_url, order_id: trialOrderId });
    }

    const orderId = crypto.randomUUID();
    const idempotenceKey = crypto.randomUUID();
    const { error: insertError } = await admin.from("payment_orders").insert({
      id: orderId,
      user_id: userData.user.id,
      provider: "yookassa",
      plan: "pro",
      period_key: body.period,
      period_months: plan.months,
      period_days: 0,
      amount_rub: plan.amount,
      currency: "RUB",
      status: "pending",
      idempotence_key: idempotenceKey,
    });
    if (insertError) {
      console.error("payment order insert failed", insertError.message);
      return json({ error: "Не удалось создать заказ. Попробуйте ещё раз." }, 500);
    }

    const response = await fetch("https://api.yookassa.ru/v3/payments", {
      method: "POST",
      headers: {
        "Authorization": "Basic " + btoa(shopId + ":" + yookassaSecret),
        "Idempotence-Key": idempotenceKey,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        amount: { value: plan.amount.toFixed(2), currency: "RUB" },
        capture: true,
        confirmation: {
          type: "redirect",
          return_url: "https://simlegacy.ru/?payment=return",
        },
        description: "SimLegacy Pro — " + plan.label,
        metadata: {
          order_id: orderId,
          user_id: userData.user.id,
          period_key: body.period,
        },
      }),
    });

    const payment = await response.json().catch(() => ({}));
    if (!response.ok || !payment.id || !payment.confirmation?.confirmation_url) {
      await admin.from("payment_orders").update({ status: "canceled" }).eq("id", orderId);
      console.error("YooKassa create payment failed", response.status, payment.code || payment.type || "unknown");
      return json({ error: "ЮKassa не смогла создать платёж. Попробуйте позже." }, 502);
    }

    const { error: updateError } = await admin.from("payment_orders").update({
      provider_payment_id: payment.id,
      confirmation_url: payment.confirmation.confirmation_url,
    }).eq("id", orderId);
    if (updateError) {
      console.error("payment order update failed", updateError.message);
      return json({ error: "Платёж создан, но не удалось сохранить заказ. Обратитесь в поддержку." }, 500);
    }

    return json({ confirmation_url: payment.confirmation.confirmation_url, order_id: orderId });
  } catch (error) {
    console.error("create payment error", error);
    return json({ error: "Внутренняя ошибка при создании платежа." }, 500);
  }
});